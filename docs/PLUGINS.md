# Plugins

A plugin adds features to MusicAmp or changes how it looks **without touching the application's code**.
It lives in its own folder under `plugins/`, which Git and updates leave alone: you update the app, and your plugins
stay installed and keep working.

> If you have edited the application's files directly, turn those edits into a plugin once and for all: you won't
> have to redo them after every update.

The example in `exemples-plugins/bonjour` uses almost everything described here, so it's a good place to start.

## Installing a plugin

1. Copy the plugin folder into `plugins/`, at the root of the app (next to `src/` and `public/`).
   Example: `plugins/bonjour/plugin.json`.
2. Open **Settings › Plugins** and enable it. If it has options, they show up right below it ("Plugin options").
3. Reload the page. If the plugin has a **server** part, restart the app as well: `docker restart musicamp`.

**Security.** A plugin's server part can do anything inside the container: read the settings, the passwords, the
library. Only install plugins whose author you know. Nothing can be installed from the web interface: the folder has
to be copied onto the server, then enabled.

Plugins don't apply to the light version of the site (`/lite`).

## Updating the app

`git pull` (or copying a new release over the old one) doesn't touch `plugins/` or `data/`: plugins stay installed and
enabled, and keep their options and data.

If an update changes the plugin API in a way that could break existing plugins, the API number goes up (see
"API number" below). Plugins written for a newer API than the app's are flagged in Settings and can't be enabled.

## What the contract covers

A plugin needs things it can rely on from one version to the next. That's the **contract**: everything described in
this document (slots, buttons, events, filters, actions…). The app commits to keeping them. A plugin that only uses
these keeps working after updates.

Everything else (files in `src/`, page HTML, CSS ids and classes, internal API routes) can change in any release.
For example, `document.querySelector('#some-button-on-the-page')` works today, but nothing guarantees that button will
still exist tomorrow. Missing a hook you need? Ask for it: adding it to the contract is the only way to guarantee it in
later versions.

## Writing a plugin

```
plugins/my-plugin/
├── plugin.json        description (required)
├── server.js          server part (optional)
└── public/            files sent to the browser (optional): CSS, JavaScript, images, fonts
    ├── style.css
    └── script.js
```

The folder name is the plugin's id: lowercase letters, digits and dashes (`my-plugin`). Folders whose name starts with
`_` or `.` are ignored (handy for a template).

### plugin.json

```json
{
  "name": "My plugin",
  "version": "1.0.0",
  "description": "One sentence saying what it does.",
  "author": "Your name",
  "homepage": "https://…",
  "api": 1,
  "browser": { "css": ["style.css"], "js": ["script.js"] },
  "server": "server.js",
  "settings": [
    { "key": "token", "type": "password", "label": "Access key", "help": "Create one on the service's website." },
    { "key": "max", "type": "number", "label": "Maximum count", "default": 10, "min": 1, "max": 100 },
    { "key": "mode", "type": "select", "label": "Mode", "options": [{ "value": "soft", "label": "Soft" }, "hard"], "default": "soft" },
    { "key": "enabled", "type": "checkbox", "label": "Send a notification", "default": true }
  ]
}
```

- `api` (required): the plugin API number the plugin was written for. Currently **1**.
- `browser.css` / `browser.js`: files from `public/`, loaded in that order on every page of the site.
- `server`: the JavaScript file for the server part, outside `public/`.
- `settings`: the plugin's options, shown under the plugin in **Settings › Plugins**, with no code needed.
  Types: `text`, `textarea`, `password`, `number` (`min`, `max`), `checkbox`, `select` (`options`).
  Each option can have `label`, `help`, `placeholder` and `default`. A `password` option is never sent back to the
  browser (the page shows "Already set"): only the server part can read it.

Only the contents of `public/` are sent to the browser (allowed types: `.js`, `.css`, `.json`, images, fonts).
`server.js` and `plugin.json` are never served.

## Browser part

The plugin's CSS is loaded after the app's and the theme's, so its rules win at equal specificity.
To avoid changing anything you didn't mean to, prefix your classes (`.my-plugin-…`).
Don't rely on the app's (Tailwind) classes in your own pages: only the ones the site already uses exist, and that list
changes between versions. To follow the accent colour chosen in Settings, use `rgb(var(--acc-500))` (or
`rgb(var(--acc-500) / .2)` for a transparent variant).

The JavaScript registers itself with `MusicApp`; the function can be `async`:

> Since 2.0, `window.MusicApp` is also available as `window.MusicAmp`. Both names point to the same object.

```js
MusicApp.register('my-plugin', async (app) => {
  app.addMenuLink({ href: '/p/my-plugin', label: 'My plugin', icon: 'fa-solid fa-star' });
  app.addPage('/p/my-plugin', { render(root) { root.innerHTML = '<h1>My plugin</h1>'; } });

  app.addToSlot('album.below-header', (el, { album }) => { el.textContent = `${album.tracks.length} tracks`; });

  app.addItemAction({
    label: 'Search on Discogs', icon: 'fa-solid fa-record-vinyl', where: ['result', 'history'],
    onClick(item) { window.open(`https://www.discogs.com/search/?q=${encodeURIComponent(item.artist + ' ' + item.title)}`); }
  });

  app.on('download:completed', (item) => app.notify(`Arrived: ${item.title}`, 'success'));

  const options = await app.settings(); // plugin options (passwords excluded)
});
```

### Pages and menu

| Function | What it does |
|---|---|
| `app.addPage(path, { render(root, { path, search }) })` | A page owned by the plugin. The path can't be one of the app's own pages (`/`, `/download`, `/import`, `/artist`, `/album`, `/log`, `/settings`). Suggested: `/p/<id>`. |
| `app.addMenuLink({ href, label, icon })` | A link in the top bar (desktop) and in the menu (phone). `icon`: a Font Awesome 6 icon (`fa-solid fa-…`). Below 1100 px wide, only the icon is shown in the bar. |
| `app.onPage(path, fn)` | Called every time the page is shown (`'*'` = every page), with `{ root, path, search }`. `root` is the content area. |

### Slots

Areas set aside in the pages where a plugin can add its own content. Each plugin gets its own block; a block left
empty disappears.

```js
app.addToSlot(slot, (el, data) => { … }, { path })   // path: only on that page (useful for page.top)
```

| Slot | Where | Data |
|---|---|---|
| `page.top` | At the top of every page (plugin pages included). | `{ path, search }` |
| `home.below-search` | Home page, below the search box and filters, above the results. | `{}` |
| `album.below-header` | Album page, below the header, once the album has loaded. | `{ album: { id, title, artist, album, cover, year, tracks: [{ title, duration }] } }` |
| `artist.below-header` | Artist page, below the header, once the artist has loaded. | `{ artist: { name, id, picture, albums } }` |

### Buttons on tracks, albums, downloads and history

```js
app.addItemAction({ label, icon, where, kinds, isVisible(item), onClick(item, { button }) })
```

- `where`: a list of
  - `result`: every track or album offered for download (Home results in grid and list view, an album's tracks and
    header, an artist's tracks; on phones, in the tracks' download menu);
  - `download`: every card in the Downloads section (in progress);
  - `history`: every row of the history.
- `kinds` (optional): `['track']` or `['album']` to show up on only one of them.
- `isVisible(item)` (optional): return `false` to hide the button for that item.
- `label` shows on hover (and as text on grid cards and in the phone menu).
- On phones, list results don't have room for it: the button is hidden there (it stays on grid cards).

The item passed to `onClick` and `isVisible`:

| Where | Item |
|---|---|
| `result` | `{ kind ('track' or 'album'), query, artist, title, album, year, cover, id }` |
| `download` | `{ id, kind, title, artist, status, progress }` |
| `history` | `{ id, kind, title, artist, album, year, completedAt, destination, libraryFiles }` |

### Actions

| Function | What it does |
|---|---|
| `app.download({ artist, title, album, kind, quality, query, cover, id })` | Starts a download, just like the site's buttons (with the same notification). `kind`: `'track'` (default) or `'album'`; `quality`: `'greater'` (lossless, default), `'exact'` (MP3 320) or `'lower'`. For an album, pass its catalogue `id` (Deezer) to get an exact track list; otherwise the search goes by keywords. |
| `app.search(text)` | Opens Home and runs that search (text or link). The URL `/?q=text` does the same. |
| `app.navigate(url)` | Opens a page of the site without reloading. |
| `app.playPreview({ url, title, artist, cover })` | Plays a preview in the bottom player. |
| `app.settings()` | The plugin's options (Settings › Plugins), passwords excluded. |
| `app.api(path, { method, body })` | Calls the plugin's server part (`/api/plugin/<id>/<path>`); returns the JSON, or throws with the server's message. |
| `app.notify(message, type)` | A message at the bottom of the screen (`info`, `success`, `warning`, `error`). |

### Live events

`app.on(event, fn)`. Server events (see the server part table) are also delivered to the browser with the same data:
`request:created`, `download:started`, `download:completed`, `download:failed`, `set:analyzed`, `library:deleted`,
`library:moved`. Two more exist only in the browser:

| Event | When | Data |
|---|---|---|
| `downloads:progress` | On every update of the downloads in progress (several times a second while downloading). | `[{ id, kind, title, artist, status, progress, speed, queued }]` |
| `search:results` | Results were just displayed on Home. | `{ query, page, items: [same item as for where: 'result'] }` |

An error in a plugin is written to the browser console. It doesn't stop the site or other plugins from working.

## Server part

`server.js` exports a function that is called once when the app starts (it can be `async`):

```js
module.exports = (plugin) => {
  plugin.log('Started');                                        // a line in the app's Logs

  plugin.on('download:completed', (item) => {                   // react to an event
    plugin.log(`Filed: ${item.artist} — ${item.title}`);
  });

  plugin.filter('source:accept', (ok, file) => (file.username === 'someone' ? false : ok)); // change a decision

  plugin.router.get('/stats', (req, res) => res.json({ total: plugin.store.get('total', 0) })); // GET /api/plugin/<id>/stats

  plugin.telegram.command('stats', { description: 'My stats', run: () => 'All good' }); // /stats command

  plugin.every(60 * 60 * 1000, async () => { /* every hour */ });
};
```

If the function throws, the plugin is skipped until the next restart; the error is shown in Settings and in the Logs.
An error in an event handler, a filter or a command is written to the Logs (at most once a minute for the same error)
and never stops the app.

### Functions

| Function | What it does |
|---|---|
| `plugin.id` | The plugin's id. |
| `plugin.log(message)` | Writes to the app's Logs, prefixed with the plugin's name. |
| `plugin.on(event, fn)` | Reacts to an event (list below). The function can be `async`. |
| `plugin.filter(name, fn)` | Changes a decision made by the app (list below). |
| `plugin.router` | An Express router mounted on `/api/plugin/<id>/`. Behind the site's login, like the rest of the API. |
| `plugin.settings.get(key)` / `.all()` | The plugin's options (Settings › Plugins), passwords included. Read again on every call, so a change in Settings applies right away. |
| `plugin.store.get(key, fallback)` / `.set(key, value)` / `.all()` | Free-form plugin data, kept in `data/plugins/<id>.json`. JSON values only. |
| `plugin.dataDir` | A folder where the plugin can write its own files (`data/plugins/<id>/`). |
| `plugin.every(ms, fn)` | Runs the function on a schedule (1 minute minimum). Doesn't run while the plugin is disabled. |
| `plugin.downloads.request({ artist, title, album, kind, quality, query, id })` | Requests a download the same way the site does (same options as `app.download`). Returns `{ success, message }`; on failure, the request goes to "Failed" and will be retried. |
| `plugin.telegram.send(text, { chatId })` | Sends a message through the bot. Without `chatId`: to every allowed chat (Settings › Security › Telegram). |
| `plugin.telegram.command(name, { description, run(args, { chatId, user }) })` | Adds a command to the bot (e.g. `/stats`). `run` returns the reply text (or nothing). Plugin commands appear in the bot's "/" menu (they then replace the list set in BotFather). `/start`, `/help`, `/aide` and `/settings` are reserved. |
| `plugin.mail.send({ subject, text, html, to })` | Sends an email through the SMTP server configured in Settings. Without `to`: to the recipients of the failure summary. |
| `plugin.tools.add({ … })` | Adds a tool to the Tools page (see "Tools page" below). |
| `plugin.tools.override(id, { … })` | Changes an existing tool: its texts, or the command it runs. |
| `plugin.tools.node(file, args)` | A command that runs a JavaScript file from the plugin's folder, to be returned by `run`. |

### Tools page

A plugin can add its own tools to the Tools page, or change the app's own. A plugin tool gets everything the built-in
ones have: its card, fields, buttons, live console, last-run summary, report and, if it wants, a "Result" view. It runs
the same way too: one tool at a time, and an action that changes things (`kind: 'write'`) asks for confirmation and
waits for downloads to finish.

```js
module.exports = (plugin) => {
  plugin.tools.add({
    id: 'count-flac',                         // id within the plugin (lowercase, digits, dashes)
    title: 'Count FLAC files',
    description: 'Counts FLAC files, folder by folder.',
    group: 'infos',                           // tab: doublons, nettoyage, infos, sync, beets, diag; otherwise "Plugins"
    icon: 'fa-calculator',                    // Font Awesome icon (optional)
    acts: ['files'],                          // what it touches: files, beets, server, deezer (labels on the card)
    fields: [{ name: 'folder', label: 'Only this folder…', placeholder: 'empty: the whole library' }],
    actions: [{ id: 'scan', label: 'Count' }],  // kind: 'write' for an action that changes things; after: 'scan' to require it first
    run: (action, fields, library) => plugin.tools.node('count.js', [library.musicDir, fields.folder]),
    results: async (library) => ({            // optional: "Result" view ("See the result" button)
      summary: '4 FLAC files.',
      items: [{ id: 'air', title: 'Air/Moon Safari', badge: { level: 'info', text: '2 FLAC' } }]
    })
  });
};
```

- `run(action, fields, library)` returns the command to run: `{ cmd, args, env }` (or a Promise).
  `plugin.tools.node(file, args)` builds one for a JavaScript file in the plugin's folder. `library` is the profile
  selected at the top of the page (`id`, `name`, `musicDir`, `beetsConfig`…).
- Whatever the command prints shows up in the console. A last line `@@résumé {"level":"ok","text":"…"}`
  (`level`: `ok`, `info`, `warn` or `error`) sets the card's summary; with `"report": { "did": […], "untouched": "…",
  "failed": […], "next": "…" }` it also sets the report of a repair. (The `@@résumé` marker is spelled exactly like
  that, accent included.)
- Fields: `text`, `checkbox`, `select` (`options: [[value, label], …]`) and `hidden`. Values are checked the same way
  as the app's (length, known choices, no disguised command-line options).
- `results(library)` returns `null` (no result yet) or `{ summary, explain: [text], legend, filters,
  items: [{ id, title, badge: { level, text }, sections: [{ label, text | list }], actions: [{ tool, action, fields,
  kind, label, confirm }] }] }`, just like the built-in tools.
- Plugin tools carry a "Plugin <name>" label. Their full id is `plugin-<plugin>-<id>`.

Changing an existing tool: its texts, or the command it runs. `original` is the previous function, so you can adapt it
instead of rewriting it.

```js
plugin.tools.override('health-zerofiles', { description: 'My own text.' });
plugin.tools.override('beet-stats', {
  run: (action, fields, library, original) => {
    const command = original(action, fields, library);
    return { ...command, args: [...command.args, '-e'] };   // here: always the exact size
  }
});
plugin.on('tool:finished', (e) => { if (e.status === 'failed') plugin.telegram.send(`${e.title}: failed`); });
```

The ids of the app's tools are the ones returned by `/api/tools` (e.g. `split-albums`, `health-dupes`,
`health-songs`, `beet-stats`, `server-doublons`). Like the rest of the server part, these additions and changes take
effect at the restart following the plugin's activation.

### Events

| Event | When | Data |
|---|---|---|
| `app:ready` | The app has started. | `{}` |
| `request:created` | A download request comes in (site, Telegram, external app, batch import, plugin). Not for retries. | `{ mode, artist, title, album, query, quality, origin }` |
| `download:started` | A source was picked and the transfer starts (one event per transfer: a track, an album, or part of an album). | `{ mode, artist, title, album, query, quality, username, files }` |
| `download:completed` | An album or track was just filed into the library. | `{ id, mode, title, artist, album, year, trackCount, tracks, username, completedAt, destination, libraryFiles, imported }` |
| `download:failed` | A search found nothing (it will be retried according to Settings). | `{ mode, artist, title, album, query, message, attempts, origin }` |
| `plex:scan` | A Plex library scan was just requested (Plex profiles only). | `{ library, profile }` |
| `library:scan` | A library scan was just requested, whether the profile uses Plex, Jellyfin, Emby or Navidrome (Navidrome scans all its libraries). | `{ server ('plex', 'jellyfin', 'emby' or 'navidrome'), library, profile }` |
| `set:analyzed` | Track recognition for a DJ set has finished. | `{ title, url, duration, found, tracks }` |
| `library:deleted` | Files were deleted from the library. | `{ files }` |
| `library:moved` | Files were moved to another profile. | `{ profile, moved: [{ from, to }] }` |
| `tool:finished` | A tool on the Tools page just finished (analysis or repair). Server side only. | `{ tool, title, action, label, kind, status, summary, profile }` (`status`: `done`, `failed` or `stopped`; `summary`: `{ level, text, report }` or `null`) |

Each plugin gets its own copy of the data: changing it has no effect on the app.
Events don't wait for plugins: a slow plugin doesn't slow down downloads.

### Filters: changing a decision

`plugin.filter(name, fn)`. The function receives the value (already passed through earlier plugins) plus some context,
and returns the new value. An error, or a value of the wrong type, leaves the value unchanged.

| Filter | Value | Context | Notes |
|---|---|---|---|
| `search:query` | The text sent to Soulseek (string). | `{}` | Can be `async`; 3 s at most, otherwise the text is left as is. Every rewrite is noted in the Logs. |
| `source:accept` | `true` (keep this file) or `false` (drop it). | `{ username, path, extension, isLossless, bitrate, size, queueLength, hasFreeSlot, uploadSpeed }` | Called for every file of every result: the function must answer immediately (no `async`). |
| `source:score` | A source's score (number; the highest wins). | `{ username, kind, folder, isLossless, bitrate, queueLength, hasFreeSlot, uploadSpeed }` | Same: immediate answer. For scale (default settings): a free, fast source scores 70,000 to 85,000; a queue takes off 15,000, plus 2,000 per position. To rule a source out, return a very low score (or use `source:accept`). |
| `import:before` | (ignored) | `{ mode, path, isFile, artist, album, title, profile }` | Called right before Beets files the music: the last chance to change the files on disk (tags…). Can be `async`; 2 min at most. The final folder is still decided by Beets (its config). |

## API number

| API | App version | Changes |
|---|---|---|
| 1 | 2.0 | First version. |

Adding a tool, a slot or an event doesn't change the number. It only goes up when a change could break existing
plugins.

## Disabling and removing

- Disabling in Settings: the browser part disappears on the next page load; the plugin's API routes, events, filters,
  commands and scheduled jobs stop right away; its server code is unloaded at the next restart.
- Removing: disable it, then delete its folder from `plugins/`. Its options and data stay in `data/plugins/` (delete
  them by hand if you don't need them anymore).
