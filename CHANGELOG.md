# Changelog

Notes for each release. Up to 2.0 the changelog was kept in French; those entries are summarised below, and the full
French text is still available in the Git history.

## 2.2 — 29 December 2026

> **Rebuild once.** The image moves to Node 24, because Node 20 no longer gets security fixes. After updating the files:
> `docker compose up -d --build musicamp` (use your own service name, `music-automation` on older installs). Nothing breaks if you do it later.

### Security

- **Two-factor sign-in** (optional): Settings › Security, on the site and the light version. Scan a QR code, then sign in with your password and, on a second screen, a six-digit code. 10 recovery codes, a server command if the phone is lost, and every other device is signed out when you turn it on, change phone or turn it off. Nothing changes until you turn it on.
- Signing out a device now also cuts its live connections (downloads, logs).
- **Passkeys** (optional): Settings › Security. Sign in with your fingerprint, your face or your device's screen lock, without typing the password or the six-digit code. Needs an https address with a domain name. On the sign-in page it has its own block, separate from the password.
- Settings › Security now explain how passkeys and two-factor sign-in work together, and how to keep and use the recovery codes. You confirm you've kept them before leaving that step.
- **Sign out** button at the top of Settings, in the player settings (Account) and in the light version. It used to be only at the bottom of Settings › Security.
- Infinite Loop theme: the selected field now has a visible outline.
- **Fixed: a new install could not be finished.** The last step of the setup wizard answered "Internal error". Existing installs were not affected.
- **Lost settings no longer open the site.** If `data/settings.json` is missing, empty or damaged on an install that had a login, the site locks and says what to do. Nothing is erased.
- **New installs ask for an account**, even when everything else is set in docker-compose, unless you choose to run without a password. Existing installs without a password don't change, but the site and the light version now show a banner. It can't be hidden when the site is opened through an internet address.
- **`AUTH_REQUIRED` in docker-compose**: `true` (in the example files) never runs without a login, `false` is for home use without one.
- **If you remove `AUTH_USER` and `AUTH_PASSWORD` from docker-compose** and no account is saved in Settings, the site now locks instead of opening. Put them back, or set `AUTH_REQUIRED=false`.
- **Telegram: on a new install, an empty list means nobody**, not everybody. "Open to everyone" is a separate checkbox. Existing bots don't change.
- Two-factor sign-in holds up when the server is killed, the disk fills up or the clock goes back.
- Signing out a device also stops the track it is playing.
- `SESSION_DAYS`: how long "Remember me" lasts (90 days by default).
- `TRUST_PROXY=true` stopped the server from starting. It now counts as 1, and Settings say when the variable is missing or invalid.
- A second MusicAmp on the same data folder refuses to start, instead of damaging it.
- The Docker examples drop the rights MusicAmp doesn't use, and it can run as an ordinary user (SECURITY.md, section 14).
- Fixed: if nothing was reading the server's output any more, MusicAmp wrote the same error to its logs without end, using a full processor core.
- Login, sessions, settings and logs are never cached, errors included, and the rest of the API is never kept by a shared proxy.
- Files that can hold a secret are readable only by MusicAmp, and keys, tokens and passwords are masked in the logs.
- `npm run test:security`: automated security tests, now run on every push along with a build of the image.

### Everything else

- **A–Z bar in Library › Albums, Artists and Playlists**, like the one in Tracks: click a letter, or slide your finger along it, to jump there, then scroll up or down from that point. It shows when the list is sorted by name, and from 30 playlists up.
- Coming back to Library › Albums or Artists from an album or artist page returns to the same place in the list, even far down.
- **Library › Albums and Artists could stop after the first 60.** At some window and card sizes, or when scrolling straight to the bottom, the next page was never requested and the loading placeholder stayed. The same protection was added to tracks, long playlists, new releases and podcast episodes.
- Library: the loading placeholder now has the shape of what is loading (round artists, square albums, same columns).
- **Artist names on compilations open the right artist.** Clicking the name of a track filed under "Various Artists" opened the "Various Artists" page. It now opens that artist's own page; if he is only on compilations, the page lists his tracks from your library, his popular tracks and his discography. An artist who also has his own albums gets a new "On compilations and other albums" section.
- "Various Artists" is no longer treated as an artist: its page only lists your compilations, and it no longer counts in your top artists or in "same artist" autoplay.
- Player search, medium-sized windows: track titles were missing from "All tracks" and the "Advanced search" link was cut off.
- **Hide the download count in the player's menu**: player settings › Playback. On by default, same choice on all your devices.
- **Settings say when a rebuild is needed**: a notice with the command, shown only while MusicAmp still runs on an outdated Node, and a line in the
  logs at startup.
- **Security: a Soulseek folder named `..` could get files outside the downloads folder deleted.** When an album download failed, and
  after an import, MusicAmp cleaned up the folder named by the remote user. With a folder named `..`, that was the parent of the
  downloads folder. Such names are now refused, and cleanup is confined to the downloads folder. Update recommended.
- **Security: a podcast feed can no longer make the server call your local network** (feed redirects, covers, episodes). A feed on
  your own network still works when you type its address yourself. Covers served by MusicAmp can no longer run scripts.
- **Security: dependency updates are now applied at startup.** With the project folder mounted as `/app`, the versions already installed
  there were kept, even when `package-lock.json` asked for newer, patched ones. A restart is now enough. The Dockerfile moves to Node 24
  (Node 20 no longer gets security fixes); `adm-zip` 0.7 and `musicbrainz-api` 2.1 as well.
- **Recommendations show where each download is**, wherever it was started: queued, searching, downloading, downloaded, then in your library.
  Once downloaded, a card gets its colors back, plays and pauses like the rest of your library, and opens its album.
- **Remove a recommendation** from its menu: another one takes its place.
- **Recommendation settings** in a window of the player, also in the MusicAmp settings: share of new releases (0 to 100%), how old a new release can be
  (one week to one year), and the source. New releases come from your own artists, similar artists and current releases in your genres.
- **Latest releases**: a page with everything that just came out, by genre, and a row on the home page (in your genres) that can be moved or hidden. The list covers the last 90 days and is kept for 12 hours; the first visit to a genre takes about half a minute.
- **Show more** under recommended albums and tracks: each click adds two rows or 20 tracks, with new suggestions found on demand.
- **Music style and type labels on recommendations**, and a single is now called a track there, like the others.
- **The volume slider controls the preview while one is playing**, then goes back to the volume of your music.
- **Large files and archives upload through any reverse proxy.** Nginx, Cloudflare and others often refuse big uploads, so a 1 GB zip failed
  with a bare "Upload failed". Archives and files over 50 MB are now sent in pieces, made smaller when the proxy still refuses them, and an
  interrupted upload resumes where it stopped. When the proxy is the one refusing, the message says so.
- **"Recommended for you" now suggests music you don't have** (player home and page): albums, EPs and tracks, newest releases first, each
  with its release date and the reason it is there. At least 70% comes from artists close to the ones you played in the last 30 days. The
  rest alternates between artists you used to play a lot, your favorite styles and your liked tracks. Preview, download, "don't suggest
  again". Rebuilt once a day; the row shows a skeleton while the list is prepared, and says why when it is empty. Source: Deezer, no key
  needed. Last.fm can be added (API key, now reserved for paid Last.fm Pro accounts) in Settings › Downloads › Player recommendations, or
  with `LASTFM_API_KEY`. Suggestions from your own library moved to "Rediscover", with its own page.
- **Player: nothing gets selected by accident.** Dragging the mouse no longer highlights text or covers, and buttons have no outline after a
  click. The outline stays for keyboard navigation (Tab); text fields, file paths and the playback log can still be selected.
- **Plex listening history in your stats**: what you play in Plex and Plexamp, on request, from the stats page, then every night if you
  like. A play made in this player is not counted twice, and the imported plays can be removed.
- **Take a track out of a compilation** (track menu): it becomes a single, or joins the artist's album it was missing from. Playlists
  follow; the old file is set aside, not deleted.
- **Card size: one slider for the home page, one for the library.** They no longer change each other.
- **Popular tracks: no more duplicate rows** when Deezer ranks two versions of a track and you have one file.
- **The Light version (`/lite`) follows the colors of the site's theme**, and its light or dark mode when left on "Auto".
- **slskd 0.26.2 and later:** an API key without a role is read-only there, which blocked the setup of a new install and sleep mode. New
  installs now declare the role, and MusicAmp says what to add for the others (`role: administrator` under the key).
- **Install: use the slskd you already have.** `installer.sh` asks, and installs MusicAmp alone. The setup wizard explains what it needs and
  checks that both containers really share the downloads folder, even when they name it differently. The installation guide also has
  blocks to paste into your own `docker-compose.yml`, with or without slskd.
- Settings › Security links to the Firefox extension, next to the API keys.
- **Clearer HTTP status codes (from the security review):** the HLS-key proxy answers 400 for a refused or invalid URL instead of 500, and the setup routes answer 410 once installation is done instead of the 401 auth wall. No behaviour change otherwise.
- **Security: updated dependencies with known vulnerabilities.** `npm audit fix` bumped axios, ws, engine.io, socket.io-adapter,
  cross-spawn (a critical advisory), semver and http-cache-semantics; `tar` was raised to 8.x and `fast-xml-parser` to 5.x (archive
  extraction and podcast-feed parsing tested on both). The
  Dockerfile now builds with `npm ci`. The only advisories left are a denial-of-service class in cheerio's HTML parser,
  which has no upgrade fix yet and is low-risk here (see SECURITY.md section 9).
- **Player: a renamed track shows its new title everywhere.** Playlists, the queue, the home page rows and an artist's popular tracks
  kept a copy with the old title, artist or album. Deleted tracks also leave those lists at once. When Beets renames the file, the
  track's place in its playlists is noted, as the tools already did.
- **Quality duplicates: the best copy is really kept.** Beets returns "320kbps" and "4:23", read as 0: between two files of the same
  format, the worse one could be kept. WAV and DSD files were not recognised as lossless either. A scan made before this version
  must be run again before applying.
- **Track duplicates: the length warning works for files known to Beets.**
- **Soulseek: bitrates given in bits per second are converted.** Such a source always came first, and an AAC could pass for lossless.
- **Jellyfin and Emby: a playlist's image is refreshed when the playlist changes in MusicAmp.**
- **Player statistics: an artist's link is looked up again after a connection failure**, instead of staying off until a restart.
- **Player, "Change the cover": only the album's own files are changed.** When several albums shared a folder, all of them got the
  new cover, in their files and through the folder's `cover.jpg`. A shared folder now keeps its images. Albums spread over several
  folders (CD 1, CD 2) are now changed entirely.
- **Undoing a cover change twice no longer deletes the folder's original image.**
- **Colors follow the theme everywhere**, in the tool and in the player: checkboxes and radio buttons (always turquoise in the tool
  outside the Apple style), text on accent-colored buttons in the player, status colors, section icons in Settings.
- **Rename an artist from the player** (v220), with the pen on the artist page or in the artist card menu: the artist page, the album
  artist of all their files, and the artist of the tracks you tick (a duo can keep its own name). If the new name already exists,
  both artists are merged.
- Fix: files moved by Beets were not followed in the download history with recent Beets versions (relative paths).
- **Editing an artist or album artist is now complete.** Beets only changed the name: the artist list (`ALBUMARTISTS`,
  `ARTISTS`), the sort name and the MusicBrainz artist id kept the previous artist, so the media server could still show it. An album
  marked as a compilation is no longer one when it is given a real artist. Plex often keeps the old artist of a file it
  already knows, even after a refresh: MusicAmp now fixes it in Plex too. If it is still wrong after two minutes, the logs say so.
- Player (v217): an album without a name (empty album tag) shows the title of its only track, or "No album", instead of a
  blank card, on the home page, in the library and on its own page.
- **Tracks: the right words in the wrong place no longer match.** Searching "Kaplan - Hank" could pick "Tour Eiffel" when
  "Hank" was the album, the artist or one of the credited musicians in the file path, or a short title found inside another word ("thank"). The check is
  in `src/downloads/titleCheck.js` (`npm run test:choice`); doubtful files come after all the others.
- **Download history follows files that move.** When tags are edited in the player or a tool runs, files moved by Beets
  are updated in the history. A file moved earlier is found again through the media server when it is played.
- **Player, Downloads page** (player v216): a finished download is also found by its file, even if its tags differ from
  the request. A file the media server does not know yet is played directly, and a library scan is requested.
- **Date format setting**: Automatic (follows the language), 31 Dec 2026, 31/12/2026, 12/31/2026 or 2026-12-31. In
  Settings › Appearance › Language and dates, and in the player's settings (player v215). One choice for the whole app:
  site, player, light version, Telegram and the failure summary. Log lines keep their fixed format. Code shared by the
  server and the pages: `public/js/date-format.js`.
- **Player, Downloads page: finished downloads are now regular library rows** (player v213): library cover, clickable
  artist and album, heart, duration and the same "…" menu, for tracks and albums. Dates are written in full. Covers were
  wrong for single tracks sharing a folder: the folder image was used instead of the one in the file.
- Downloads: a cross clears the search field, in the history and in Failures.
- Player, Downloads page: **the "From the player" filter no longer misses downloads**. It now recognizes every way to
  download from the player ("Find online" and catalog pages, an artist's tracks, "Complete the album", "Not the right
  track", retried failures), including requests made before the page existed. The origin is saved with each finished
  download, and follows the request even if its title or artist is corrected in Failures.
- **Downloads page in the player** (player v212), below "Your stats" and in Library on a phone, with a counter in the
  menu while something is in progress. It shows everything requested in MusicAmp, or only what was requested from the
  player: in progress (progress, speed, place in the source's queue), failures (next attempt, retry in another quality)
  and finished (play the track, open the album). Items in progress are always listed; the rest covers 7 days, or 30.
  A single queued request or import line can now be cancelled. New module `src/playerDownloads.js`, which only reads the
  existing lists; requests made from the player are remembered for 30 days in `data/player-downloads.json`.
- Back-to-top button: it stays round and in place when the mini player is shown (it stretched to the bar's height).
- **Menus and the "Add to a playlist" window stay on screen** (player v211): they open below their button, or above it
  when there is not enough room, and scroll inside on very small windows. The playlist window was placed before its list
  was loaded, then grew past the bottom of the screen.
- **Logs: filters.** Six types you can combine (searches, downloads, failures and retries, filing and tags, music server
  and playlists, system), a level (everything, warnings and errors, errors only) and a text field. Errors and warnings
  are colored, and Copy and Export take only the lines shown. Types come from `src/logKinds.js`, the same in every
  language. After a lost connection, lines are no longer shown twice. `GET /api/logs` accepts `kind` and `level`.
- **Downloads: search the history and the failures** by title, artist, album, track or file name (accents and case
  ignored). The same text applies to both tabs, with a link when the other one has results too; in Failures it works
  together with the state filter. "Select all" and the bulk actions only touch the lines shown.
- Both are in the light version too.
- **Much faster player pages and search** (player v210).
  - **Local library index** (`src/libraryIndex.js`, Plex, Jellyfin and Emby): MusicAmp keeps the list of tracks, albums
    and artists in memory and in `data/library-index`, so search, Library lists and filters, artist and album pages
    answer without asking the server. On a simulated Plex with 30,000 tracks: 3-word search 1.35 s to 0.01 s, track
    filter 1.48 s to 0.01 s, artist page 0.37 s to 0.002 s. It is used only when it matches the server (counts, last
    addition, checked regularly) and dropped as soon as MusicAmp changes the library; the server is asked directly
    while it is read again. A search with no exact match still uses the server's own (typo-tolerant) search.
  - **Fixed: search had become 2 to 3 times slower** while playlists were read in the background (since v205, and
    after each search for the hearts). Background reads now wait for what you asked (`src/serverGate.js`), and kept
    playlists are read again every 15 minutes instead of every minute.
  - Searches asked directly to Plex send their requests in parallel and never twice.
  - Player: a new search cancels the previous one and starts sooner; Library lists, stats and mixes show their saved
    copy at once; an album or artist is requested on hover or as soon as the finger touches it; the first tracks of
    the Library are drawn first.
  - Tests: `npm run test:index`.
- **Autoplay and radio no longer play one artist's albums in a row.** Most candidates came from three albums of the
  current artist, the ranking favoured them, and "Artist feat. X" counted as someone else. Candidates now come from the
  whole library (closest genres, tempo, year, key and mood in the tag analysis), plus the server's similar tracks and a
  few by the same artist. Per ten tracks: at most two by an artist and one from an album, with at least two other
  artists in between; tracks played in the last 3 days come last. The limits loosen when the library has nothing else
  close. It stays in the current library. Recommendations keep their own rules. Test: `npm run test:autoplay`.
- **Sort a playlist** (player v208): date added (oldest or newest first) or title (A to Z, Z to A), remembered for each
  playlist on the device. Playback without shuffle follows the order shown, also when started from a card; changing the
  sort of the playlist being played reorders its queue from the current track, and tracks added by hand stay in place.
  "Date added" is the playlist's own order on the server (new tracks go to the end): servers don't all give the date.
- Share dialog on phones: the close button is now below the window, like the queue; the window moves up to make room.
- Share image on iPhone: the cover behind the card is now blurred there too (Safari ignores the canvas blur filter, so it stayed sharp).
- Share dialog on phones: the title, the size badge, the close button and the format buttons stay inside the window on narrow screens and with wider fonts.
- **Long playlists open much faster** (player v205). The server read them from Plex / Jellyfin / Emby 200 tracks at a time,
  one after the other (4.5 s for 2,000 tracks on a simulated Plex). Now:
  - the first tracks show as soon as the first batch arrives (0.5 s), the rest is read 6 batches at a time and joins the
    page and the queue (1.4 s in all);
  - contents are kept in memory and, for long playlists, on disk (`data/playlist-cache`), as long as the server says the
    playlist hasn't changed: 0.1 s, even after a restart. Long playlists are read ahead at startup and when the player
    opens; one changed by MusicAmp is read again right away in the background;
  - long answers are compressed (306 KB to 37 KB);
  - on the device, saved pages survive player updates and unrelated actions; after a change, the page waits up to 0.9 s
    for the server before showing the saved copy.
  Liking a track in a long "Liked tracks" playlist is faster too (9.2 s to 2 s on the same simulation).
- Share dialog: a click made before the image is ready is no longer lost.

- **Filter in playlists**, Liked tracks included (player v204): searches title, artist and album, ignoring accents and
  case; play, shuffle and a click on a row use the tracks shown, like Library > Tracks. Row numbers stay the place in the
  whole playlist, and the filter is kept when coming back to the page (?q=).
- Share dialog (player v204): light or dark card (sun / moon button, remembered); "Artist - Title" as text to copy; on
  phones the format and theme buttons are at the bottom; messages show at the top so they don't cover the buttons.
  Browsers without native sharing get a list of apps (WhatsApp, Telegram, Messenger, Discord, Instagram, X, Bluesky,
  email): the image is copied, or downloaded when copying isn't possible, then the app opens.

- **Automatic genres after each import** (Settings › Library › profile options, **off by default**): when an album
  arrives without a genre, MusicAmp fills it in from MusicBrainz, then Deezer, like the Genres tool's "Fill in"
  strategy, then asks the media server to rescan. Only the genre is written; a genre already in the files is kept; the
  Tools page's preview is untouched (separate plan file, `beets-genres.js --plan`). Each genre set is logged.

- **Emby, at the same level as Plex, Jellyfin and Navidrome**, per library profile: setup wizard, Settings › Library
  (connection, library list), rescan after each import, playlists (Tools › Playlists, add after a download, playlist
  following), server tools (connection check, comparison with Beets, duplicates, scan, metadata refresh, maintenance
  tasks "Scan media library" and "Cache file cleanup", playlists), and the whole player: library, search, filters,
  A–Z index, album and artist pages, playlists, original or MP3 playback, covers, liked tracks (Emby favourites),
  plays reported to Emby, autoplay (Instant Mix), track details, offline. Emby and Jellyfin share one code
  (`src/mediaBrowser.js`; `src/jellyfin.js` and `src/emby.js` are its two instances): Emby differences are the
  `X-Emby-Token` header, numeric ids and playlist creation by query parameters. Variables `EMBY_URL`, `EMBY_API_KEY`,
  `EMBY_LIBRARY_ID`, `EMBY_USER_ID`, `EMBY_RESCAN_DELAYS`; `MEDIA_SERVER=emby`. Tested against an imitation of the Emby
  API (29 checks, setup page, Settings, player in a browser); Jellyfin re-tested the same way, unchanged.

- Share dialog (player v202): Copy / Download / Share centered; the image size is in a framed badge with an icon.
- Share dialog (player v201): the image size in pixels (e.g. 1080 × 1920) shows next to the close button and follows the
  chosen format; it is only in the dialog, never on the image.
- Share dialog (player v200): the preview sits in a fixed-size frame, so the window keeps its shape and the format
  buttons stay in place when switching formats; the old image stays until the new one is ready (no blank frame).
- Tools: the "Genres" tool moved from the Info tab to the Beets tab.

- **"Find online" results become playable when they arrive** (player v199): a track downloaded from the search page's
  online results turns into "In your library" with a play button as soon as it is really in the library (not just
  downloaded); a click plays it. An album gets "In your library: open it". Watched every 20 s for 30 min after a
  download finishes, without reloading the page. Album pages and the artist's top tracks already did this.
- **Story format for share cards**: vertical 1080×1920, the square card's composition, centered away from the areas that
  story apps cover at the top and bottom.

- **Video titles: all kinds of brackets and quotes.** Besides 【 】 and the others, ornamental, mathematical, full-width
  and small brackets (❨ ❩, ❲ ❳, ⟪ ⟫, ｛ ｝, ⦅ ⦆, 〘 〙…) are understood. Japanese, Chinese and Korean quotes (「 」, 『 』, 《 》,
  〈 〉…) surround the track's NAME: it is kept, and "米津玄師 MV「Lemon」" gives artist 米津玄師, title Lemon (before, the
  title was removed as if it were a label). "周杰倫 Jay Chou【告白氣球】Official MV" gives the bracketed title when the rest
  is the channel's name. Full-width dashes (－, ―) separate artist and title, "｜ Label" at the end is dropped, the
  ideographic space counts as a space. Versions (remix, edit, extended, live…) and guests (feat.) are still kept; French
  « » quotes are not touched. 30 new regression cases (`dev/tests/video-title-cases.js`), shared with the Firefox
  extension 1.4.0, which applies the same rules.

- **Faster long playlists** (player v198): a playlist draws its first 150 tracks at once and the next ones as you
  scroll, like Library › Tracks; playing, shuffle and menus still use the whole playlist, and coming back to the page
  finds the same position. On a 3,000-track playlist (simulated slow phone) tracks show in about 0.9 s instead of 5 s.
- Hearts: one request for all the page's tracks, right after they are shown (instead of one per 200 tracks); on the
  server, simultaneous requests share a single read of the "Liked tracks" playlist (Plex), Jellyfin favourites are read
  3 batches at a time.

- **Hearts in the player's track lists** (album, artist, playlist, search, library, liked tracks…): a heart at the end
  of each library track; a click likes or unlikes it without starting playback. Hearts always show, empty or full
  (player v197). In "Liked tracks", an unliked track stays in the list until you leave and come back, so a wrong click
  can be undone. The Now Playing heart and
  the list hearts stay in step. Code: `js/like-hearts.js` (player only, not on the site); state looked up for the whole page in one request
  (`POST /api/player/liked/lookup`).
- slskd: "Reconnect" when slskd stays stuck in "Connecting" for 20 s or its Soulseek status can't be read; waking it up
  forces a reconnection (DELETE then PUT /api/v0/server) when slskd is stuck, refuses, or still isn't connected after
  6 s, and logs slskd's exact answer. Status labels are never cut, only the account name.

- **No more endless loading in the player after a MusicAmp restart.** A request left without an answer (server
  restarting, dead connection) now ends with an error after 45 s (3 min for actions) instead of leaving a page or the
  settings on grey placeholders forever; the list of libraries no longer waits more than 8 s.
- Quiet refresh of a page (newer data from the server): a frozen copy of the page stays on top until the new covers are
  ready, so nothing blinks while the page is rebuilt underneath.

- **Fixed: the player flickered on opening.** A page refreshed in the background whose data change at every request
  (the home page's random shelf) was redrawn again and again; after an update the player also reloaded once more. Now a
  background refresh redraws the page once at most, quietly (no grey placeholders, scroll kept), the player page comes
  from the server when it answers within 1.2 s (so an update needs no reload), and a reload only happens when the
  version really changed. Measured: from hundreds of redraws to none, and no extra reload after an update.
- **slskd status on computers is back to its previous look**, in the top bar: "Slskd connected (account)" with the Sleep
  / Wake up button beside it (screens 1280 px wide and more). Narrower screens and phones keep the compact badge; in its
  panel the status and the button are on one line, the account name shortened with "…" if needed.
- Share card: long titles (remix, featuring…) are no longer cut: the text shrinks, then wraps (up to three lines on the
  square card, two on the mini player), and the cover gets a little smaller if needed.
- Infinite Loop theme: the bottom of the "p" of the app name is no longer cut off.

- **Share a track as an image** (player, track menu "…" › Share as image; also the share button of the track playing:
  in the playback bar on computers, under the playback controls of the expanded Now Playing screen on phones, next to
  Timer and Queue). Two formats, chosen in a centered picker: square (large cover, title,
  artist) and mini player (horizontal capsule with small cover, title, artist), in the colors of the cover. Preview, then
  three buttons: "Copy" puts the image in the clipboard, to paste anywhere (shown only where the browser can copy
  images); "Download" saves the PNG; "Share" opens the phone's or browser's share sheet directly with
  the image (the PNG is prepared beforehand, so iPhone accepts opening the sheet on the tap); a browser that can't share
  files downloads the image and says so. Drawn on the device: nothing is sent to the
  server. No progress bar, play button, album name or app name on the image.

- **Two new themes: Spotify and Deezer** (Settings › Appearance), each with a light and a dark mode, on the site and in
  the player. Spotify: near-black or white backgrounds, bright green, round green ▶ buttons with a black icon. Deezer:
  night-blue or white backgrounds, electric purple, rounder corners. Colors only: no logo and no brand font.

- **Genres tool (Tools › Infos › Genres).** Fills in missing genres, adds to existing ones, replaces them, or only
  normalizes them (case, synonyms such as "hip hop" → "Hip-Hop", duplicates), for the whole library or any Beets query
  (a track, an album, an artist, a selection). Sources: MusicBrainz (community-voted genres of the release group), then
  Deezer. "Preview" lists every album, before → after, and writes nothing; "Apply" applies that preview as it is, in the
  background with progress in the console. Only the genre changes (`beet modify -a -M`): other tags, paths, files and
  covers are untouched. Works with Beets 1.x (`genre`) and 2.x (`genres`). Script: `scripts/beets-genres.js`.
- Tools: choices in drop-down lists of the tools are now translated.

- **Phone: the Now Playing screen slides vertically.** It opens and closes as a full-width vertical slide instead of
  shrinking toward the bottom-right corner, and follows the finger while it is dragged down: released past a third of the
  screen or with a quick flick it closes from where it is, otherwise it springs back. The drag doesn't start on the
  progress or volume slider, in a scrolled list, or for a mostly horizontal swipe. Computers keep the previous animation;
  "reduce motion" still turns animations off.

- **Copy tracks from one playlist into another (Tools › Playlists).** The new merge button on a playlist opens its tracks
  with checkboxes (select all), a destination (an existing playlist or a new one), and shows the tracks already in the
  destination as "already there". Selected tracks are added at the end, in the source's order, without duplicates (a track
  twice in the source is offered once); the source playlist is never changed. Large selections are sent in batches of
  2,000.

- **Player connection indicator.** In the player's top bar: a green Wi-Fi icon when everything works, orange "Offline"
  when offline mode is chosen, red "No internet" (plane icon) or "Server unreachable" (server icon) when the device has no
  network or MusicAmp doesn't answer, then green "Back online" for 5 seconds. Color, icon and text always go together.
  No flicker: a change coming from the network shows only after 15 seconds without another change (a 3-second drop shows
  nothing). A tap explains the state. It only concerns the player's connection, not slskd.

- **The player opens at once, even on a slow network.** The page, its files and its translation are served from the
  device and checked with the server in the background (stale-while-revalidate); the home page, albums, artists and
  playlists already seen show their saved copy at once, then are redrawn if the server answers something else. Measured
  with a server answering in 3 s: the page appears in 0.2 s instead of 6.6 s, the home page in 0.35 s instead of 15.5 s.
  Saved pages are kept per library profile and per player version (7 days, 300 pages at most), forgotten after any change
  to the library (favorite, playlist, tags, deletion, a download arriving) and when signing out. Download states, the
  queue, settings and the audio itself are never served from a saved copy.
- **Updates no longer interrupt listening.** A new version of MusicAmp is installed in the background and the player
  reloads only when nothing is playing (or at once if it was just opened and has not played yet). Tracks kept offline,
  their information and saved covers are never touched by an update (tested: update from one version to the next with a
  kept track). The saved player page is forgotten when the language changes.
- Under the hood: `/i18n.js` in the player page now carries the language (`{{=lang}}` in HTML pages is replaced by the
  page's language code); the service worker precaches the files the page really uses instead of a fixed, outdated list.

- **Video titles with unusual brackets are cleaned.** Labels or channel names between 【 】, 「 」, 『 』, 《 》, 〔 〕,
  〖 〗 or full-width brackets are removed from the title, like those between [ ]; versions (remix, edit, extended, live…)
  and guests (feat.) are kept. Before, "Wildest Word【useless seconds】" was searched with the label and no file matched.
  Regression tests: `npm run test:titles`.
- **A search text corrected by hand is really used.** When the search text of a failure is edited, the file is now
  chosen on the words of that text (in any order), not on the original title; the corrected text stays for every later
  retry, and the final tags still come from the requested track.
- **Tracks downloaded from an album page become playable without leaving the page.** The page now compares track by
  track (not the number of missing tracks) and keeps watching the tracks asked from it for 30 minutes, including tracks
  that Beets filed in another album. The scroll position is kept.
- **The slskd status is in the top bar of every page**, between the logo and the Player link: green plug (connected),
  orange moon (asleep or disconnected from Soulseek), red triangle (slskd unreachable). A click shows the full status and
  the Sleep / Wake up button. On narrow screens only the dot and the icon remain.

- **The accent color now belongs to the theme.** Each bundled theme has its own accent, one for light mode and one for
  dark mode, chosen to read well on its backgrounds (buttons, links, tabs, sliders). The color chosen per library
  profile in Settings › Appearance now only colors the logo (header, player, login page, browser tab and home-screen
  icon), so you still see at a glance which library you are in. Themes without an accent keep the original orange.
- **New theme, "Infinite Loop":** retro-futuristic and understated. Warm ivory and platinum in light mode, warm
  graphite in dark mode (no pure white or black), condensed Instrument Serif titles, Instrument Sans text,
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
- **Edit track and album info from the player:** a pencil in "Track info" (… menu) and "Edit album info" in an album's
  … menu. Title, artist, album artist, album, year, track and disc numbers, genre. Beets rewrites the tags (always written
  to the files, even when the Beets config says `write: no`) and files the music, the media server is rescanned and asked to re-read the edited track or album (Plex keeps what it already
  knows about a file otherwise), and the page reloads once it has caught up. Artist fields suggest the artists
  already in the library as you type (arrow keys, Enter or click), to keep exactly the same spelling. The exact name
  comes first, and names that differ only by case ("Orelsan", "OrelSan") are both listed.
- **Changing the language no longer stops the music.** While a track plays, the player switches language in place
  (menus, current page, playback bar, settings) without reloading; the page quietly reloads later, only once nothing is
  playing (paused for 20 s, or paused and in the background), so the last few texts kept in memory follow. When nothing
  plays, it reloads right away as before. Queue, track and position are kept in every case.
- **Resuming after a reload is checked.** Some browsers (Safari, iOS) accepted the jump back to the saved position
  before the sound started and then played from the start, with the progress bar elsewhere and no move to the next
  track at the end. The position is now checked once the sound really plays and set again if needed; the bar shows
  where playback will resume. The position is saved every second (and when the app goes to the background) instead of
  every 5 s.
- **Music comes back after a phone call.** A pause nobody asked for (call, voice message, another app taking the sound)
  is told apart from a pause made with the button, the lock screen, headphones, the sleep timer or another tab. If the
  app went to the background right after it and you come back within 10 minutes, playback resumes at the same place;
  when the browser refuses (often on iPhone), a short message says to press ▶. A pause you made yourself never restarts
  on its own, nor does unplugging headphones with the app open, or a change of audio output at that moment. When the
  phone resumes the sound itself (Android), the player follows instead of thinking it is paused.
- **A track that ends without saying so still moves on.** If a track stops at its very end without the browser's end
  signal (seen on phones after an interruption), the player now goes to the next track.
- **Player title bar on iPhone:** the album or playlist name shown at the top when scrolling is drawn sharp (it could
  stay blurry after its fade-in).
- **The player finds failures requested anywhere in MusicAmp.** A track or album that failed after being requested from
  the site's search, a batch import, Telegram or the player now shows "In failures · next attempt at 14:05" on its
  player card or greyed row (search results, discography, popular tracks, missing album tracks). Clicking a quality
  retries that Failures entry instead of starting a separate request: no duplicate request, no second Failures line,
  and the progress shows everywhere. Matching is strict: the same catalog id, or the same type, artist and exact title
  (case, accents and punctuation ignored, version words such as "Remix" or "Live" kept; a different album rules a track
  out). When several entries match, a short list lets you pick one, or make a new request. When the existing request
  is in another quality, you choose between the two before anything starts. Requests now remember which catalog their
  id comes from.
- **Player cards follow retries made elsewhere.** A track or album waiting in Failures keeps being followed (every 20
  to 30 s) on the player's pages, so when it is retried, automatically or from the Failures page, its card switches
  back to searching, then downloading, then to the library, without reloading. Waiting cards now also show the quality
  buttons, to retry right away.
- **Asking again for something that is waiting in Failures retries it right away.** From the player's "Find online",
  a track or album that found no source used to show the same "No source: will try again later" when clicked again,
  until the automatic retry. The click now relaunches its Failures entry immediately (like its Retry button).
- **Player search: better top result.** Artists are ranked by how well their name matches what you typed, so
  "alpha wa" puts Alpha Wann first instead of Alpha Blondy. When no artist name matches, a matching album comes first.
- **No more French in an English interface** on Downloads › Searches in progress ("New search: title only",
  "12 files found at 9 sources", the result line and the next attempt time) and in a few log lines (quality fallback,
  candidate tables, search timings, cover statistics, the player's requests).
- **Playback keeps going when a track's file has moved.** After an edit, a Beets move or a rescan, the media server
  gives the track a new number and the old one answers 404. The player used to treat that as an unreadable file, try
  the converted versions, skip to the next track, and stop after three. It now looks the track up again by title,
  artist and album, waits up to two minutes for the rescan if needed, and resumes at the same position. Media server
  errors (5xx) now pause and retry the same track instead of skipping it.
- **"Not the right track".** When a download finishes fine but the audio is another song (a mislabeled file on
  Soulseek), report it from the player (track "…" menu) or from Downloads › History (a thumbs-down button on a single
  track, or on each track of an album). That exact file is never picked again: from the same source, and from any other
  source sharing the same file name with the same size. The rest of that person's files stay usable. The wrong file
  goes to `.a-supprimer` at the root of the music folder (nothing is erased, see Tools › "Empty .a-supprimer"), is
  removed from Beets, and the track is requested again right away, with the artist and title of the original request
  (not those of the wrong file, whose tags belong to the other song). Downloads now remember the exact source file;
  older history lines are matched by source and file name.
- **Downloads filed by MusicAmp itself are now in the Beets database.** When Beets leaves a download where it is (a
  duplicate it skipped, for instance), MusicAmp files it in the music folder as before, and now also registers it in
  Beets without moving or retagging it. Same for a missing track added to an album folder that is already filed.
  Until now these files existed in the library but not in Beets, so their info could not be edited. Files filed that
  way by an older version are registered the first time you edit them from the player.
- **Edited single-track downloads move with their album artist.** A track that is alone in its album (a single found
  online) gets its album artist, album, year and genre changed on the album, so Beets files it in the right folder.
- **Player search with several words:** "orelsan sale pute" now finds the track even though the words are split between
  the artist and the title (the media server only matched the whole phrase inside one field).
- **Same artist, two spellings:** when the library has the same artist under names that differ only by case or accents
  ("Orelsan" / "OrelSan"), the artist page shows the albums of both, and search lists the artist once.
- "Find online" requests interrupted by a server restart are released after 3 minutes (instead of 10) if their
  transfer does not come back, and a failed or interrupted request shows the quality buttons again to retry it.
- **Discography filter by release type:** on an artist page (library or catalog), chips next to "Discography" show
  All, Albums, EPs, Singles and Compilations, with their counts (only the types the artist has).
- **The player updates itself when a download arrives.** On an artist page, an album downloaded from the discography
  shows "Arriving in your library…", then joins the albums you own as soon as the media server has it, and the
  popular tracks it contains become normal, playable rows, without reloading the page. A release opened from the
  catalog shows a link to the library album once it is there. The server also forgets its cached library lists for a
  few minutes after each scan, so nothing stale is served in the meantime.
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
