<div align="center">

<img src="public/player/icons/icon-512.png" alt="MusicAmp" width="120">

# MusicAmp

**Search for a track or an album, pick a quality, and it shows up in your Plex, Jellyfin, Emby or Navidrome library, tagged and filed.**

A self-hosted web app (Docker) that drives [slskd](https://github.com/slskd/slskd) (Soulseek), [Beets](https://beets.io) and your media server. It also comes with its own music player, podcasts included.

![Version](https://img.shields.io/badge/version-2.2-orange)
![Docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)
![Node.js](https://img.shields.io/badge/node.js-server-339933?logo=nodedotjs&logoColor=white)
![Languages](https://img.shields.io/badge/interface-English%20%7C%20Fran%C3%A7ais-blue)

</div>

<table>
  <tr>
    <td width="50%"><a href="docs/screenshots/search-light.png"><img src="docs/screenshots/search-light.png" alt="Search, light theme"></a></td>
    <td width="50%"><a href="docs/screenshots/search-dark.png"><img src="docs/screenshots/search-dark.png" alt="Search, dark theme"></a></td>
  </tr>
  <tr>
    <td width="50%"><a href="docs/screenshots/player-light.png"><img src="docs/screenshots/player-light.png" alt="Player, light theme"></a></td>
    <td width="50%"><a href="docs/screenshots/player-dark.png"><img src="docs/screenshots/player-dark.png" alt="Player, dark theme"></a></td>
  </tr>
</table>

<p align="center"><sub>Click a screenshot to see it full size.</sub></p>

## Contents

- [How it works](#how-it-works)
- [Features](#features)
- [Browser extension](#browser-extension)
- [What's new in 2.2](#whats-new-in-22)
- [What's new in 2.1](#whats-new-in-21)
- [Quick install](#quick-install)
- [Documentation](#documentation)
- [Security](#security)
- [Disclaimer](#disclaimer)

## How it works

```
 You (web, phone or Telegram)
        │  "Daft Punk – One More Time", FLAC
        ▼
 MusicAmp ──► looks the track up (Deezer, MusicBrainz, SoundCloud,
        │      YouTube Music, Beatport, Bandcamp)
        │
        ├──► slskd (Soulseek): finds files, picks the best source,
        │                       starts the download
        ├──► Beets: tags, cover art, renaming, filing
        └──► Plex, Jellyfin, Emby or Navidrome: rescan, the track appears
                       in your player (Plexamp, Jellyfin, Emby, any Subsonic app…)
```

If nothing is found, the request goes to the **Failures** list and is retried later on its own.

A media server is optional. Without one, MusicAmp still downloads, tags and files your music, and the player, podcasts and offline features keep working.

## Features

### Search

- One search across Deezer, MusicBrainz, SoundCloud, YouTube Music, Beatport and Bandcamp, with merged, de-duplicated results.
- Paste a link (Spotify, Deezer, YouTube, Apple Music, Tidal, SoundCloud, Shazam…) and MusicAmp finds the track.
- Advanced search through MusicBrainz: artist, title, album, label, genre, country, year range, release type, live or studio.
- Electronic music mode: label, genre (Beatport list), BPM and key in Camelot notation, with compatible keys.
- Artist and album pages, audio previews, and a quality choice: **FLAC**, **MP3 320 kbps** or **below 320 kbps**.

### Downloads (through slskd / Soulseek)

- Picks the best source on its own: requested quality, speed, queue length, and a temporary blacklist for sources that fail.
- Fallback searches (simplified title, no "feat.", and so on) when the first one comes back empty. If the requested quality can't be found, a lower one is tried for that attempt only: the request keeps the quality you asked for.
- Live progress, with each step shown as it really is: queued at the source (position and estimated wait), request sent, connecting, started, transferring.
- **History**: find past downloads, select them (all of a given day in one click), turn them into a playlist, move them to another library, delete them.
- **Failures**: automatic retries (growing or fixed delay, limited or unlimited attempts), manual retries, bulk actions, edit the search text or the quality.
- Failure digest by e-mail and/or Telegram.
- **List import**: a list of searches (CSV, JSON or plain text) processed a few at a time, even with the page closed.
- **Playlists and sets**: paste a playlist, album, profile or DJ set link and pick the tracks to import (see [What's new](#whats-new-in-21)).
- **File upload** from your computer (tracks, album folders, or .zip / .tar archives): files go through Beets and land in the library like a download.
- **API for other apps**: with a key (Settings › Security), another app on your server can search and request downloads — this is what the [browser extension](#browser-extension) uses.

### Library

- **Beets**: tags, embedded covers, customizable folder and file naming.
- **Library profiles**: several folders or server libraries (say "Music" and "Electronic"), each with its own Beets naming, accent color and app name.
- **Plex, Jellyfin, Emby or Navidrome**, chosen per library: automatic rescan after each import, playlists. All four work the same way.
- **Tools page**: split albums, files outside Beets, quality duplicates, missing tags or covers, genres, empty folders, duplicate tracks across albums and compilations; Beets actions; server sync and maintenance. Anything that changes files runs in two steps (analyze, then apply), with live output.
- **Playlists tool**: create, rename, delete and fill your server playlists by searching the library, or copy tracks from one playlist into another.

### Player

A full music player at `/player`, for your Plex, Jellyfin, Emby or Navidrome library.

- Home with new releases, mixes and **"Recommended for you"**: albums, EPs and tracks you don't have, newest first, picked from what you play lately, your styles and liked tracks (from Deezer, with Last.fm as an optional second source), with a preview and a download button.
- Search, library (albums, artists, tracks, playlists), queue, shuffle, repeat, a "Now playing" screen, liked tracks (a heart on every library track).
- Playlists you can sort (date added, title) and filter; playback follows the order shown.
- Share a track as an image (square, story or mini player).
- Installs as an app on phone and desktop, with lock-screen controls.
- **Offline**: keep playlists and episodes on the device and play them without a network. Downloads are checked so a cut-off file is caught and fetched again.
- Switches between server and device copies on its own when the network drops and comes back, without losing your place.
- Shows the quality of what's actually playing (device copy, server transcode or original file), and a "Track info" panel with tags (editable), file details and locations.
- Listening stats and a yearly recap, with the option of adding what you play in Plex and Plexamp.
- "Find online" to grab a track that isn't in your library yet.
- Artist pages show the full discography, including albums you don't have yet; missing tracks can be downloaded in one tap.
- **Podcasts**: search by show or host, 19 categories to browse, resume where you stopped, episodes kept offline.
- A **Diagnostics** page that measures playback and slow pages, useful when something stalls.

### Telegram bot

Send a link or "artist title" to the bot, pick the result and the quality, and the download starts. Only the chats you allow can use it.

### Settings

- Login page, optional passkeys and two-factor sign-in, per-device sessions (list and remote sign-out), anti-bot check after repeated failures, Telegram allow-list, security policy.
- Cover cache, source selection, failure retries, e-mail digest (built-in SMTP client, no extra dependency).
- slskd sleep mode: disconnects from Soulseek when nobody is using the site, reconnects when someone comes back.
- Look: bundled themes (Spotify, Deezer and Infinite Loop among them), each with its own accent color for light and dark mode, your own themes dropped into `themes/` without rebuilding anything, a logo color per library profile, and the app name.
- Light, dark, or **automatic by time of day**: light from 7:00 to 20:00 by default (you pick the hours), with a slow fade between the two. The choice follows you on every device, and the player can have its own.
- Interface in **English** or **French**. Adding a language is documented in [docs/ADDING-A-LANGUAGE.md](docs/ADDING-A-LANGUAGE.md).

### Plugins

Add pages, buttons, Telegram commands or tools, react to downloads, or restyle the site, without touching MusicAmp's code: plugins live in their own folder and survive updates. See [docs/PLUGINS.md](docs/PLUGINS.md).

## Browser extension

A companion **Firefox extension** puts a MusicAmp button on the pages you browse — YouTube, SoundCloud, Bandcamp, and more (Apple Music, Deezer, Tidal, Qobuz, Beatport…). One click sends the track, album or playlist on the page to your server, which downloads it into your library. It connects to MusicAmp through an API key you create in **Settings › Security › "Access for other apps"**.

**[Install it on Firefox Add-ons »](https://addons.mozilla.org/firefox/addon/musicamp-for-firefox/)**

## What's new in 2.2

Full list in [CHANGELOG.md](CHANGELOG.md).

**Updating from 2.1?** Rebuild once, to move to Node 24: `docker compose up -d --build musicamp` (use your own service name).

**Library**

- **Emby**, at the same level as Plex, Jellyfin and Navidrome: setup, rescans, playlists, server tools and the whole player.
- **Genres**: a tool fills in, adds, replaces or tidies up genres (MusicBrainz, then Deezer), with a preview before anything is written. An option, off by default, does it for each album that arrives without a genre.
- **Edit tags from the player**: title, artist, album, year, track number, genre. Beets rewrites the files and the server is rescanned.
- **"Not the right track"**: report a mislabeled file. It is set aside, never picked again, and the track is requested again.

**Player**

- **"Recommended for you" now looks beyond your library**: new albums, EPs and tracks from similar artists, with release dates, based on what you've been playing lately. Suggestions from your own library moved to "Rediscover".
- **Plex listening history in your stats**: import it once, then every night if you like.
- **Take a track out of a compilation**: it becomes a single, or joins the artist's album it was missing from.
- **Playlists**: sort by date added or title, filter by title, artist or album, and play in the order shown. Long playlists open much faster.
- **Hearts** in every list of library tracks, to like a track in one tap.
- **Share a track as an image**: square, story or mini player, on a light or dark card made from the cover. Copy it, download it or send it to an app.
- Opens at once, even on a slow network, and updates without cutting the music.
- Picks up where it was after a phone call, a reload, or a file that moved.
- Downloads show up and become playable without reloading the page.

**Look**

- New **Spotify**, **Deezer** and **Infinite Loop** themes, card size sliders (one for the home page, one for the library), and an accent color that comes from the theme.
- The **Light version** (`/lite`) follows the colors of the site's theme.

**Security and install**

- Two security fixes (file names from Soulseek, podcast feeds), and dependency updates applied at startup.
- Use the slskd you already have, or add MusicAmp to your own `docker-compose.yml`.

## What's new in 2.1

Full details in [CHANGELOG.md](CHANGELOG.md).

**Works without a media server.** The setup wizard now asks whether you have one. If you don't, downloads, tagging, filing, the player's offline mode and podcasts all work; pages that need Plex, Jellyfin, Emby or Navidrome explain why instead of failing. Plug a server in later from the settings, no reinstall needed.

**Podcasts.** Subscribe by searching a show or a host's name (Apple Podcasts directory and gpodder.net), by pasting an RSS feed, an Apple Podcasts link or the show's web page, or by importing an OPML file. Browse 19 categories with the most popular shows in each. Episodes resume where you stopped, with −15 s / +30 s and speed controls. Download episodes for offline listening; played episodes are cleaned up after 7 days. All episodes are kept, and long feeds (thousands of entries) load as you scroll.

**DJ set analysis.** In List import › Playlists and sets:

- Paste a SoundCloud, YouTube or Mixcloud set, or upload a recording from your computer (deleted from the server once analyzed).
- Tracklists from the description and from comments are **merged**, not just "longest wins". SoundCloud comments keep their timestamp: you see what people wrote while each track played, and a track named in a comment at 34:30 is suggested for the "ID" at 34:00.
- Shazam listens to the set (12 s every 45 s, with speed compensation for pitched records), and tracks from the written tracklist that Shazam missed are added back, so nothing gets lost.
- MusicAmp looks for **the same set on other platforms** (artists, venue, series and date are read from the title) and adds tracks the other versions have. A wrong match can be excluded for good.
- Each track has its cover, and a click plays a 30 s preview. Tick what you want, pick one quality, and **Import** starts the downloads.

**Player.**

- More reliable playback: survives network drops and the gap between two tracks on mobile, and no longer starts playing on its own on desktop.
- Offline files are checked for integrity, and a "kept offline only" filter works in Tracks and in search.
- Recommendations mix albums and artists, with some discovery (the old behavior is still available as an option).
- Real playback quality and a "Track info" panel.
- Close button stays in place in the mobile queue; no accidental zoom on mobile.

**Downloads.**

- A fallback to a lower quality no longer overwrites the quality you asked for in the Failures list.
- Playlists created from the history show up first in the player.
- One-click selection of a day's downloads in the history.

**English URLs everywhere.** Pages now have English paths in every language (`/player/search`, `/player/library?tab=tracks`, `/tools`…). Old French URLs, bookmarks and home-screen shortcuts redirect to the new ones.

## Quick install

You need a Linux server with **Docker** and **Docker Compose**. A media server (Plex, Jellyfin, Emby or Navidrome) and Telegram are optional.

```bash
git clone https://github.com/traerin/MusicAmp.git
cd MusicAmp
./installer.sh
```

The script asks whether you already run slskd, then for the web port and your music folder. It starts MusicAmp (and slskd if you need it), then prints the site address and an **installation code**. Open the address: a wizard asks for the code, then your account, your Soulseek account, your media server if you have one, Telegram… and tests each setting. There are no files to edit.

The script only writes inside this folder and refuses to overwrite anything that already exists (docker-compose file, container with the same name, port in use).

> **Installed before 2.0?** Your container is named `music-automation` (manual install) or `music-app` (installer.sh). Nothing to change; just use that name instead of `musicamp` in the commands from the docs.

**Already running slskd?** Keep it: answer yes when the script asks, and MusicAmp is installed alone and connects to yours. It needs an API key with the `administrator` role and access to slskd's downloads folder. [How to](docs/INSTALLATION.md#already-running-slskd)

**One `docker-compose.yml` for everything?** Paste the MusicAmp service into yours, with or without the slskd one. [Blocks to copy](docs/INSTALLATION.md#add-musicamp-to-your-own-docker-composeyml)

Step-by-step install, manual setup and **every environment variable**: [docs/INSTALLATION.md](docs/INSTALLATION.md).

## Documentation

| Document | What's in it |
|---|---|
| [docs/INSTALLATION.md](docs/INSTALLATION.md) | Install step by step, environment variables, updates, troubleshooting |
| [INSTALLATION.txt](INSTALLATION.txt) | Short reference: what the installer creates, everyday commands |
| [SECURITY.md](SECURITY.md) | Login, two-factor sign-in, HTTPS, Telegram, recovery, backups, container rights, security tests |
| [docs/PLUGINS.md](docs/PLUGINS.md) | Extend or restyle MusicAmp without touching its code |
| [docs/ADDING-A-LANGUAGE.md](docs/ADDING-A-LANGUAGE.md) | Translate the interface into a new language |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each version |

## Security

If the site can be reached from the internet: keep the login on (`AUTH_REQUIRED=true`), turn on two-factor sign-in (Settings › Security), and put it behind an **HTTPS** reverse proxy (Caddy, Nginx Proxy Manager, Traefik), or better, a VPN (WireGuard, Tailscale). HTTPS is also what lets browsers keep music and episodes offline. Details in [SECURITY.md](SECURITY.md).

Never publish your `.env` file or the `data/` folder: they hold your passwords and keys.

## Disclaimer

This tool automates existing software (slskd, Beets, Plex, Jellyfin, Emby, Navidrome). You alone are responsible for what you download: respect copyright and the terms of the services involved. Support artists and buy their music (Bandcamp, Beatport, Qobuz…).

<!-- License: pick one on GitHub (Add file > Create new file > name it "LICENSE" > "Choose a license template"), then add a line here such as "Released under the MIT License". -->
