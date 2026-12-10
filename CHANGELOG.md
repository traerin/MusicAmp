# Changelog

Notes for each release. Up to 2.0 the changelog was kept in French; those entries are summarised below, and the full
French text is still available in the Git history.

## Next version (unreleased)

- **The accent color now belongs to the theme.** Each bundled theme has its own accent, one for light mode and one for
  dark mode, chosen to read well on its backgrounds (buttons, links, tabs, sliders). The color chosen per library
  profile in Settings › Appearance now only colors the logo (header, player, login page, browser tab and home-screen
  icon), so you still see at a glance which library you are in. Themes without an accent keep the original orange.
- **New theme, "Infinite Loop":** retro-futuristic and understated. Warm ivory and platinum in light mode, deep
  midnight blue in dark mode (no pure white or black), condensed Instrument Serif titles, Instrument Sans text,
  Space Mono for times and labels. The six 1977 colours give it its structure (one per menu section, a band under the
  header and on the player bar, markers before titles), and panels and buttons have a light "Platinum" bevel.
  Fonts are bundled (SIL OFL).
- **Archives in file uploads:** Import › Upload files now takes .zip, .tar and .tar.gz archives. Each one is unpacked on
  the server and handled like the folder inside it (one import per album folder, CD1/CD2 subfolders kept); only audio
  files and cover art are kept, and the archive is deleted afterwards. Password-protected, damaged or oversized archives
  (more than twice the upload size limit once unpacked) are refused with a clear message.
- **Upload size limit as a setting:** chosen in the setup wizard (Folders step) and in Settings › Downloads, from 512 MB to
  8 GB (2 GB by default). The `UPLOAD_MAX_MB` variable still works and takes priority when set.
- The accepted formats now say that .m4a covers both AAC and ALAC (it always did).
- **Card size slider** next to Grid / List on the home page, and in the player's Library (it also sets the size of the
  cards on the player's home rows). Smaller cards fit more per row. Remembered on each device; double-click to go back
  to the original size. Computer and tablet only: phones keep two columns.
- "Néon de nuit" theme: the player's progress and volume bars are always magenta, not only on hover.
- On a wide screen, the notifications button now sits just left of the page content, and the "back to top" button
  just right of it, instead of at the far edges of the screen.
- **Missing tracks that were downloaded are now linked.** On an album page or in an artist's popular tracks, a track
  downloaded on its own often lands in another album of the library (a single, a compilation, another edition, or
  credited "Artist feat. …"). It used to stay greyed out as missing, even after a restart. MusicAmp now looks for it in
  all of the artist's tracks, and the row becomes a normal, playable track as soon as the media server has it.

## 2.1 — 9 December 2026

### Works without a media server

- Search, downloads, import and the library tools all work without Plex, Jellyfin or Navidrome. The server side already
  didn't need one; the interface now says so instead of showing errors, and the setup wizard lets you skip that step.
- In the player, Podcasts and "On this device" are available without a media server too.

### Podcasts

- New Podcasts page in the player (left menu; Library › Podcasts on phones) with three tabs: **My podcasts**,
  **Explore** (19 categories with the most popular shows in each) and **Downloaded** (episodes kept on the device,
  grouped by show).
- Search as you type, by show name or by person (a host or guest is found through their episodes), across the Apple
  Podcasts directory and gpodder.net. If one directory is down, results come from the other and the page says so.
- Subscribe from a search result, an Apple Podcasts link, a show's web page (the feed is looked up on the page), a raw
  RSS/Atom feed URL, or an OPML file.
- Feed handling is more forgiving: a second attempt with browser headers for sites that block scripts, Atom feeds,
  stale directory feeds replaced by the one found on the show's site, and very large feeds (Radio France) that used to
  hit the XML parser's entity limit. When something really isn't a feed, the error says what was received.
- New episodes are checked every night, with a badge for unplayed ones. Playback resumes where you stopped (saved on the
  device and on the server), with −15 s / +30 s, speed from 0.8× to 2× and "mark as played".
- Episodes can be downloaded to the device. The button shows a spinner while downloading, then a trash icon to remove
  it. When the browser can't store files (plain http, private browsing), the button stays visible but greyed out, with
  an explanation on hover or tap. Played episodes are removed from the device after 7 days.
- Every episode ever seen is kept, one file per show in `podcast-episodes/` (existing data is migrated at startup; the
  old `podcasts.json` is kept as `podcasts.json.avant-episodes`). Long shows load 50 episodes at a time as you scroll.
- Podcast images go through a small server relay (images only, never towards the local network).
- Episodes stay separate from music: they don't show up in Tracks, stats or recommendations.

### DJ sets (Import › Playlists and sets)

- **New sources:** Mixcloud (published tracklist or the one in the description; no listening-based recognition, since
  Mixcloud encrypts its stream) and a **set recording uploaded from your computer**, recognised by listening like a
  SoundCloud set. The file is deleted from the server afterwards (3 GB and 6 h max).
- **The most complete tracklist:** the description, tracklists posted in comments, and tracks named in timed
  SoundCloud comments are now merged instead of keeping only the longest one. Duplicates are skipped, an "ID" line is
  replaced by the track a comment names at the same moment, and tracks from the written tracklist that Shazam missed
  are added at the end of the analysis.
- **Timed SoundCloud comments** are shown under the track that was playing when they were posted. Questions ("ID?")
  and reactions ("tune!") are ignored.
- **The same set elsewhere:** when a set is opened, MusicAmp looks for other uploads of it on SoundCloud, YouTube and
  Mixcloud, and adds the tracks they have that yours doesn't. The set title is split into artists, venue, city, event
  or collective, and date, and the filler is dropped ("full recording", "live", "HD"…), so
  "[Tribalism] Roulita (full recording) @ essaim, Paris / 15Mai2026" is searched as "roulita essaim",
  "roulita tribalism" and "roulita". A match needs the same artists, part of the venue or event, a close duration and,
  when both are dated, the same date (a DJ often plays the same party several times).
- A version that isn't the same set can be ignored for the page, or **excluded** for good (stored in
  `data/related-excluded.json`, with a way to restore it). When nothing is found, "Search details" shows what was read
  from the title and how many results passed each step.
- Every recognised track has its cover; clicking it plays the preview. Below the list, one quality setting for all
  selected tracks and an "Import N tracks" button that starts the import right away.
- The history of links and analyses is no longer limited to the last 50.

### Player

- **Offline tracks are checked before being kept.** A conversion cut short by the source could leave a 10-minute track
  saved as 1 minute. Each download is now checked against the expected size and duration and retried if it fails;
  a short copy found during playback is replaced, and playback continues from the server.
- **More reliable playback:** pause stays paused after automatic recoveries, a network drop no longer counts as a broken
  file, ▶ reloads the track at the right position after an error, the player knows when the *server* is unreachable
  (not just the network), and a stuck "loading" retries after 20 s.
- New **Diagnostics** page (⚙ › Offline › Diagnostics): checks every offline track against the library and the server
  file, keeps a log of the last 500 playback events, and can re-download suspicious tracks.
- Offline downloads: written to storage as they arrive, pause/resume, speed shown, up to 3 at a time when nothing is
  playing, and music playback always gets priority over covers and downloads.
- Offline tracks are marked in every list, with an "available offline" filter in Library › Tracks and in Search.
- **More varied recommendations:** "Recommended for you" starts from 5 liked tracks from different albums and artists,
  with at most 2 tracks per album and 3 per artist, and nothing you played in the last few days.
- 10-band **equalizer** with presets, a **sleep timer**, a guided tour, loading skeletons, and several open tabs that
  stay in sync.
- **English URLs** in every language (`/player/search`, `/player/library?tab=tracks`, `/player/offline`…). Old French
  URLs still redirect.

### Covers and tags

- Advertising images that some download sites put in place of the album cover are detected and replaced with the
  official cover (Deezer, then Apple Music, then MusicBrainz / Cover Art Archive), comparing images visually rather
  than byte for byte.
- New **Covers** tool, "Upload my cover" from the tools and from the player, and every "to check" result in the tag
  tools can now be acted on, with editable fields.
- DJ software prefixes ("9A - 130 - Artist") are removed from tags before filing.

### Downloads

- **Fallback quality kept on failure:** a request that had fallen back (lossless not found, 320 taken instead) and then
  failed during transfer used to land in "Failed" as 320. It now keeps the quality originally asked for.
- Download history: select all downloads from a given day in one click.
- A playlist created or extended from the Downloads page now shows up first in the player's "recently modified".

### Languages

- MusicAmp is available in **English**: site, player, setup, login, tools, logs, Telegram bot and email summaries.
- Other languages can be added without coding: see [docs/ADDING-A-LANGUAGE.md](docs/ADDING-A-LANGUAGE.md).
- The documentation is now in English.

### Performance

- The server's cover cache moved to `data/covers`, so it survives container updates.
- Playlist images and the player's home rows are cached; calls to the media server are measured in
  `/api/diagnostics/perf`.

### Housekeeping

- `installer.sh` now speaks English, and finds the installation code whichever language the logs are in (a new
  install logs in English, so the code wasn't shown at the end of the script).

- Old French-named pages of the light version (`/lite`), left behind by file-copy updates, are removed at startup
  (only when their replacement exists; the old addresses redirect).
- Removed outdated notes: `LISEZMOI.txt`, `CHANGELOG-push.md`, `docs/AUDIT-1.9.9.md`, and the French copies of the
  security and language guides (`SECURITY.md` and `docs/ADDING-A-LANGUAGE.md` replace them).

### Updating

- New dependency `fast-xml-parser` (podcasts): after updating, run `docker exec musicamp npm install`, then
  `docker restart musicamp`.

## 2.0 — 25 November 2026

The project was renamed **MusicAmp**.

- **Built-in player** at `/player`: installable app, home page with mixes and recommendations, library, playlists,
  queue, shuffle, lock-screen controls, offline playlists, "On this device" page, full artist discographies including
  albums you don't have yet, and one-tap download of missing tracks.
- **Jellyfin and Navidrome** supported alongside Plex, chosen at setup or later in Settings › Library.
- **Security:** a real login page with server-side sessions, rate-limited login attempts, Basic auth removed, password
  recovery through `AUTH_RESET`, a strict Content Security Policy by default, stronger SSRF protection, no third-party
  scripts.
- **Plugins:** a documented plugin API for the browser and the server ([docs/PLUGINS.md](docs/PLUGINS.md)).
- **State machines:** every object that changes status goes through one declared state machine
  (`src/stateMachines.js`, readable view in `docs/ETATS.md`).
- **Tools page, second version:** tools grouped by what you want to do, result views, one-click repairs and reports.
  New tools for split albums, duplicate tracks, incomplete albums, empty files and files left in the downloads folder.
- **Downloads:** unlimited patience when a source's queue is slow, staggered and progressive retries, albums assembled
  from several sources, quality fallback when sources fail.
- A lighter version of the site for slow connections, at `/lite`.

## 1.9.9 — 4 November 2026

- Listening-based recognition: "Right" / "Wrong" feedback to measure progress.
- File uploads survive page changes and can be cancelled.
- Download progress shown on the Downloads page, as in notifications.
- Six retro themes, each in light and dark.
- Source queue position shown, SoundCloud tried after the other sources, a single search field for text or links.
- Duplicate failed requests merged; misfiled folders (site names, compilations, nameless tracks) cleaned up.
- Speed diagnostics and faster, more robust searches.

## 1.9.6 — 26 October 2026

- **Listening-based recognition of SoundCloud sets** (beta): Shazam is run on the set when no tracklist is written,
  with a queue, skips for faster analysis, "deep listening" that compensates for DJ pitch changes, and a time-remaining
  estimate.
- Import › Playlists and sets tab (beta).
- Settings texts rewritten; Apple-style tabs; light mode by default; first bundled theme ("Nuit violette") and custom
  themes in `themes/`.
- Automatic cleanup of slskd's ever-growing search database.
- Many interface fixes for phones.

## 1.9 — 16 October 2026

- "Apple" interface style (glass effects, pill selectors, animated phone menu) alongside the classic one, per profile.
- "Searches in progress" shown step by step; at most 5 notifications at once.
- Failed requests can be filtered and sorted; albums assembled from several sources with missing tracks fetched one by
  one.
- Per-profile settings, source queue settings, tags prepared before Beets.
- Batch import: pause/resume, filters, export of rows not started yet, no row limit.
- Logs: date on every line, copy and export buttons.

## Earlier versions (up to 14 October 2026)

- External API to search and download from another app (e.g. fadarr), failure summaries by Telegram and email.
- One-step installer (`installer.sh`) and a setup wizard on first launch.
- Batch import page, file upload tab, Plex playlists, library profiles (colour, app name, Beets naming).
- Beatport (API) and Bandcamp (via Brave Search) sources, "electro" search mode with label, genre and key filters.
- Failed requests: checkboxes, "retry for X attempts", bulk delete, retry all, quality menu.
- Automatic slskd watchdog, accent-free fallback searches, better matching of remixes and album track names.
- Fonts and icons served locally.
