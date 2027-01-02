# Installation

> **Installed before 2.0?** Your container is named `music-automation` (manual install) or `music-app` (installer.sh). Nothing to change: just use that name instead of `musicamp` in the commands below.

## Which install fits you?

| Your situation | What to do |
|---|---|
| Nothing installed yet | [Automatic install](#automatic-install-recommended): the script sets up MusicAmp **and** slskd |
| slskd already runs, here or on another machine | [Automatic install](#automatic-install-recommended) too: answer **yes** to "Do you already have slskd running?" and MusicAmp is installed alone. Read [Already running slskd?](#already-running-slskd) for the two things it needs |
| You keep everything in one `docker-compose.yml` of your own | [Add MusicAmp to your own docker-compose.yml](#add-musicamp-to-your-own-docker-composeyml), with or without the slskd block |
| You want every setting in a `.env` file | [Manual install](#manual-install-advanced) |

In every case the browser setup wizard does the rest, and tests each connection before saving it.

## Automatic install (recommended)

On a Linux server with Docker and Docker Compose:

```bash
git clone https://github.com/traerin/MusicAmp.git
cd MusicAmp
./installer.sh
```

(If your copy came from a zip and the script won't start: `bash installer.sh`.)

1. The script checks Docker, then makes sure it **won't overwrite anything**: it stops if a `docker-compose.yml` or `slskd/slskd.yml` already exists in this folder, if a `musicamp` or `musicamp-slskd` container exists, or if the chosen port is taken. It only writes inside the project folder; a main compose file elsewhere (say `/opt/docker`) is never touched.
2. It asks whether you **already run slskd** (it notices one running in Docker on this server). If you do, yours is used and nothing is installed next to it: see [Already running slskd?](#already-running-slskd)
3. It asks for the **web port** (3000 by default) and your **music library folder** on the server (for example `/NAS/Music`, created if it doesn't exist and you agree).
4. It creates `docker-compose.yml` (a separate Docker project named `musicamp`), `slskd/slskd.yml` (with a generated API key), the `data/` and `downloads/` folders, builds and starts MusicAmp and slskd, then prints the address and the **installation code**.
5. Open the address. The **setup wizard** asks for the code, an admin account, your **Soulseek account** (written straight into slskd's config, which connects right away), checks the folders, then asks about your media server (Plex, Jellyfin, Navidrome, or "Continue without a media server"), and optionally Telegram, Beatport and Brave Search.

### With or without a media server

A media server (Plex, Jellyfin, Emby or Navidrome) is **optional**. You choose at the "Media server" step of the wizard:

| | Without a media server | With Plex, Jellyfin, Emby or Navidrome |
|---|---|---|
| Search, downloads, imports, filing into `MUSIC_DIR` (Beets) | ✅ | ✅ |
| Library tools (duplicates, tags, covers, Beets…) | ✅ | ✅ |
| Player: podcasts, "On this device" (offline music already kept) | ✅ | ✅ |
| Player: library, playlists, recommendations, stats | ➖ a page explains what to connect | ✅ |
| Server rescan after each download, adding to playlists | ➖ | ✅ |

The music folder (`MUSIC_DIR`) is needed either way: that's where downloaded tracks end up.

**Connect a server later** in Settings › Library. It takes effect immediately, without reinstalling or restarting, and without touching your settings, downloads or history. Existing installs don't need to do anything.

Day to day:

| Action | Command (in the project folder) |
|---|---|
| Stop / start | `docker compose stop` / `docker compose up -d` |
| Update | `git pull && docker compose up -d --build` |
| Logs | `docker logs musicamp` |
| Change the port or library | edit the lines marked ◀ in `docker-compose.yml`, then `docker compose up -d` |
| Start over | `docker compose down`, then `./installer.sh --force` (old files are kept as dated copies) |

For better Soulseek results, forward the port shown at the end of the script on your router (50300 by default, incoming connections).

---

## Already running slskd?

Keep it. MusicAmp only talks to its API: it doesn't change your configuration, your shares or your account, and you can keep using slskd's own page. It needs two things.

**1. An API key with the `administrator` role.** In slskd's `slskd.yml`:

```yaml
web:
  authentication:
    api_keys:
      musicamp:
        key: PASTE_A_LONG_RANDOM_KEY_HERE   # openssl rand -hex 32
        role: administrator
```

The `role` line matters: without it, slskd treats the key as read-only, and since slskd 0.26.2 the setup test and sleep mode are refused. If your slskd is configured with environment variables, `SLSKD_API_KEY=your_key` does the same (slskd 0.24.2 and later) and already has the right role. Restart slskd after the change.

**2. Its downloads folder, mounted in MusicAmp too.** MusicAmp picks up the finished files there. It must be the same folder *on the server*; the path inside each container can differ:

```
slskd container      /mnt/nas/downloads  →  /app/downloads
MusicAmp container   /mnt/nas/downloads  →  /downloads        (DOWNLOADS_DIR=/downloads)
```

The wizard checks this for real: it drops a small file there and asks slskd whether it sees it.

Which address to give MusicAmp (`SLSKD_URL`, or the wizard):

| Where slskd runs | Address |
|---|---|
| Same `docker-compose.yml`, or same Docker network | `http://slskd:5030` (its service name) |
| Same server, with `network_mode: host` or in another compose project | `http://SERVER-IP:5030` |
| Another machine | `http://ITS-IP:5030`. The downloads folder must then be reachable from both (NAS share) |

Never `localhost`: inside the MusicAmp container, that is MusicAmp itself. If slskd runs behind a VPN container (`network_mode: service:gluetun`), use the VPN container's name, with port 5030 open on it.

---

## Add MusicAmp to your own docker-compose.yml

For a setup where one `docker-compose.yml` already runs everything. Nothing else in that file changes.

**1. Get the project** next to your other services, for example:

```bash
cd /opt/docker
git clone https://github.com/traerin/MusicAmp.git musicamp
```

**2. Paste this under your existing `services:`** and adapt the lines marked ◀.

```yaml
  musicamp:
    build: /opt/docker/musicamp                    # ◀ where you cloned the project
    container_name: musicamp
    restart: unless-stopped
    ports:
      - "3000:3000"                                # ◀ left side: the port you will open
    environment:
      - PORT=3000
      - TZ=Europe/Paris                            # ◀
      - SLSKD_URL=http://slskd:5030                # ◀ see the table above
      - DOWNLOADS_DIR=/downloads
      - MUSIC_DIR=/music
      - BEETS_CONFIG=/app/data/beets-config.yaml
      - AUTH_REQUIRED=true                         # ◀ false: no login, only for a home network nobody else can reach
      - TRUST_PROXY=                               # ◀ 1 behind a reverse proxy, empty otherwise
    cap_drop:                                      # only the rights MusicAmp uses (SECURITY.md, section 14)
      - ALL
    cap_add:
      - DAC_OVERRIDE
      - FOWNER
    security_opt:
      - no-new-privileges:true
    volumes:
      - /opt/docker/musicamp/data:/app/data        # settings and history: keep this one
      - /opt/docker/musicamp/themes:/app/themes
      - /mnt/nas/downloads:/downloads              # ◀ the folder where slskd saves its downloads
      - /mnt/nas/Music:/music                      # ◀ your music library
```

**3. slskd:**

- **You already have it** (in this file or elsewhere): add nothing, just follow [Already running slskd?](#already-running-slskd).
- **You don't**: paste this too. slskd is what downloads from Soulseek, so MusicAmp can't download without it.

```yaml
  slskd:
    image: slskd/slskd:latest
    container_name: slskd
    restart: unless-stopped
    ports:
      - "5030:5030"                                # slskd's own page (optional)
      - "50300:50300"                              # Soulseek; forward it on your router for better results
    environment:
      - PUID=1000                                  # ◀ owner of your folders
      - PGID=1000                                  # ◀
      - TZ=Europe/Paris
      - SLSKD_API_KEY=PASTE_A_LONG_RANDOM_KEY_HERE # ◀ openssl rand -hex 32; same key in the wizard
      - SLSKD_USERNAME=slskd                       # ◀ login of slskd's page
      - SLSKD_PASSWORD=CHANGE_ME                   # ◀
      - SLSKD_SLSK_USERNAME=your_soulseek_name     # ◀ created on first login if it's free
      - SLSKD_SLSK_PASSWORD=your_soulseek_password # ◀
      - SLSKD_DOWNLOADS_DIR=/downloads
      - SLSKD_SHARED_DIR=/music                    # what you share with others
    volumes:
      - /opt/docker/slskd:/app
      - /mnt/nas/downloads:/downloads              # ◀ same folder as above
      - /mnt/nas/Music:/music:ro                   # ◀ read-only
```

**4. Start only the new services**, then read the installation code:

```bash
docker compose up -d --build musicamp
docker logs musicamp
```

(Add `slskd` to the first command if you pasted its block.) Open `http://SERVER-IP:3000` and follow the wizard: it asks for the code, your account, the slskd key, checks the folders, then your media server.

> **Plex, Jellyfin, Emby or Navidrome in the same file?** Use the service name in the wizard too, for example `http://jellyfin:8096`. With `network_mode: host` (common for Plex), use the server's IP.

To update: `cd /opt/docker/musicamp && git pull`, then `docker compose up -d --build musicamp` in your compose folder.

---

## Manual install (advanced)

Every setting in a `.env` file, with the project folder mounted as `/app`. The rest of this document covers that method, and the [variable reference](#10-reference-every-variable) applies to all of them.

## Contents

1. [Requirements](#1-requirements)
2. [Folder layout](#2-folder-layout)
3. [Get the project](#3-get-the-project)
4. [Set up slskd](#4-set-up-slskd-soulseek)
5. [Fill in the `.env` file](#5-fill-in-the-env-file)
6. [The `docker-compose.yml`](#6-the-docker-composeyml)
7. [Beets](#7-beets-filing-the-library)
8. [Start and run the setup wizard](#8-start-and-run-the-setup-wizard)
9. [First settings in the interface](#9-first-settings-in-the-interface)
10. [Reference: every variable](#10-reference-every-variable)
11. [Updating](#11-updating)
12. [Troubleshooting](#12-troubleshooting)

---

## 1. Requirements

| Item | Required | Why |
|---|---|---|
| Linux server with **Docker** and **Docker Compose** | ✅ | Everything runs in containers |
| **Soulseek** account (free, created by slskd on first login) | ✅ | Where the files come from |
| A storage folder (NAS, disk) | ✅ | Downloads and library |
| **Plex**, **Jellyfin**, **Emby** or **Navidrome** | ➖ optional | Automatic rescan, playlists, the player's library |
| **Telegram** bot | ➖ optional | Request tracks from Telegram |
| **Beatport** account, **Brave Search** key, **SMTP** server | ➖ optional | Beatport search through its API, Bandcamp results, e-mail digest |

---

## 2. Folder layout

Example (adjust the paths):

```
/opt/docker/                       ← DOCKER_CONFIG_PATH
├── docker-compose.yml
├── .env
├── musicamp/                      ← this repository (mounted as /app in the container)
│   ├── beets-config.yaml
│   └── data/                      ← created automatically: settings, history… (never publish)
└── slskd/                         ← slskd config (slskd.yml)

/mnt/nas/                          ← NAS_PATH (seen as /NAS in the containers)
├── downloads/                     ← DOWNLOADS_DIR = /NAS/downloads
└── Music/                         ← MUSIC_DIR     = /NAS/Music (your Plex, Jellyfin, Emby or Navidrome library)
```

Both containers mount the same storage. The example uses the same path (`/NAS`) in both, which keeps things simple; only the folder on the server has to be the same.

---

## 3. Get the project

```bash
cd /opt/docker
git clone https://github.com/traerin/MusicAmp.git musicamp
cd musicamp
cp .env.example ../.env
cp docker-compose.example.yml ../docker-compose.yml
cp beets-config.example.yaml beets-config.yaml
```

---

## 4. Set up slskd (Soulseek)

slskd is the Soulseek client; MusicAmp drives it through its API.

1. Create `/opt/docker/slskd/` and a minimal `slskd.yml`:

   ```yaml
   web:
     authentication:
       api_keys:
         music_automation:
           key: PASTE_A_LONG_RANDOM_KEY_HERE   # same value as SLSKD_API_KEY in .env
           role: administrator                 # without it the key is read-only
   directories:
     downloads: /NAS/downloads
   ```

   To generate a key: `openssl rand -hex 32`

2. The username and password (`SLSKD_USER` / `SLSKD_PASS` in `.env`) are used for both slskd's web interface and your Soulseek account.

3. slskd runs with `network_mode: host`, so MusicAmp reaches it through the **server's IP** (for example `http://192.168.x.x:5030`), or `http://172.17.0.1:5030` (the default Docker gateway).

> Soulseek is about sharing. Share a folder in slskd (`shares`): some users refuse accounts that share nothing.

---

## 5. Fill in the `.env` file

The `.env` sits **next to** `docker-compose.yml`. Open it and fill in at least:

```dotenv
DOCKER_CONFIG_PATH=/opt/docker
NAS_PATH=/mnt/nas
MUSICAMP_PORT=3000

SLSKD_URL=http://192.168.x.x:5030
SLSKD_API_KEY=the_same_key_as_in_slskd.yml
SLSKD_USER=your_soulseek_name
SLSKD_PASS=a_password

DOWNLOADS_DIR=/NAS/downloads
MUSIC_DIR=/NAS/Music
```

With the setup wizard (step 8), only the paths, the port and the Soulseek account (`SLSKD_USER` / `SLSKD_PASS`) are needed in `.env`: slskd, folders, media server, Telegram and the rest are set in the browser. You can also put everything in `.env`: see the [variable reference](#10-reference-every-variable).

> ⚠️ `.env` holds your passwords. It's listed in `.gitignore` and must **never** be published.

---

## 6. The `docker-compose.yml`

`docker-compose.example.yml` is ready to use: it passes every `.env` variable to the container (an empty variable turns the feature off). Things to know:

- `musicamp` is **built** from this repository (`build:`) and the repository is mounted as `/app`: updating the files and running `docker restart musicamp` is enough.
- Storage is mounted as `/NAS` in **both** containers.
- `TZ` sets the time zone (log times, e-mail digest).

---

## 7. Beets (filing the library)

`beets-config.yaml` (copied from `beets-config.example.yaml` in step 3) sits at the root of the repository, seen as `/app/beets-config.yaml`. Make sure `directory` matches `MUSIC_DIR`:

```yaml
directory: /NAS/Music            # same as MUSIC_DIR
library: /app/beets.db

import:
  move: yes
  copy: no
  write: yes
  autotag: yes
  timid: no
  quiet: yes
  resume: yes
  incremental: no
  quiet_fallback: asis
  none_rec_action: asis
  duplicate_action: skip
  log: /app/beets.log

plugins: fetchart embedart scrub

fetchart:
  auto: yes
  minwidth: 500
  sources: filesystem coverart albumart

embedart:
  auto: yes

paths:
  default: '%if{$albumartist,$albumartist,$artist}/$album%if{$year, ($year)}/$track - $title'
  singleton: 'Non-Album/$artist - $title'
  comp: 'Compilations/$album%if{$year, ($year)}/$track - $title'
```

> Formats starting with `%` must be **in single quotes**, or Beets rejects the file.
> With several library profiles, each profile gets its own generated config in `data/beets/`: naming is then set in **Settings › Library**.

---

## 8. Start and run the setup wizard

```bash
cd /opt/docker
docker compose up -d --build
docker logs musicamp
```

In the logs, look for:

```
🛠️ INSTALLATION: open the site in your browser to set up MusicAmp.
🔑 Installation code: ABCD-EFGH
```

(In French: « Code d'installation ».)

Open `http://SERVER-IP:3000`. Until setup is done, every page leads to the **wizard**:

1. **Installation code** (the one in the logs): only someone with access to the server can configure the site. A new code is created on each restart.
2. **Admin account**. "No password" is offered for home-only use, unless `AUTH_REQUIRED=true` (the default in the example files).
3. **slskd**: address and API key, a "Generate" button, a block ready to paste into `slskd.yml`, and a "Test" button.
4. **Folders**: downloads and library, checked (and created if needed); `beets-config.yaml` is created, or its `directory` line updated.
5. **Media server** (optional): Plex, Jellyfin, Emby or Navidrome, connect then pick the music library from a list (for Jellyfin and Emby, also the playlist owner). Or "Continue without a media server".
6. **Options** (optional): Telegram bot, Beatport account, Brave Search key.
7. **Summary** › "Finish": everything applies without a restart, then you land on the home page.

What you enter is saved in `data/settings.json` and takes precedence over `.env` (an empty field falls back to `.env`). A new install already configured through `.env` (with `SLSKD_API_KEY`) skips the wizard if it has `AUTH_USER` and `AUTH_PASSWORD`, or `AUTH_REQUIRED=false`. Otherwise the wizard only asks for the code and an account.

## 9. First settings in the interface

Gear icon, top right:

| Tab | What to do |
|---|---|
| **Security** | Username and password if the site can be reached from outside your home; allowed Telegram chats |
| **Downloads** | Sources, failure retries, e-mail digest (SMTP), slskd sleep mode, Brave Search key for Bandcamp |
| **Library** | Profiles (several folders / Plex, Jellyfin, Emby or Navidrome libraries) and Beets naming |
| **Look** | Accent color, app name, interface language |

Settings made in the interface are saved in `data/settings.json` and **take precedence** over `.env`.

---

## 10. Reference: every variable

Key: 🟢 required · ⚪ optional · 🔧 advanced (rarely needed).

### Docker Compose (used in `docker-compose.yml`, not by the app)

| Variable | | Example | Purpose |
|---|---|---|---|
| `DOCKER_CONFIG_PATH` | 🟢 | `/opt/docker` | Folder holding `musicamp/` (this repository) and `slskd/` |
| `NAS_PATH` | 🟢 | `/mnt/nas` | Host storage, mounted as `/NAS` |
| `MUSICAMP_PORT` | 🟢 | `3000` | Web port |
| `SLSKD_USER` | 🟢 | `my_name` | Username for slskd's web interface **and** the Soulseek account |
| `SLSKD_PASS` | 🟢 | — | Matching password |

### App: essentials

| Variable | | Default | Purpose |
|---|---|---|---|
| `PORT` | ⚪ | `3000` | Listening port (compose sets it to `MUSICAMP_PORT`) |
| `SLSKD_URL` | 🟢 | `http://172.17.0.1:5030` | slskd's address as seen from the container |
| `SLSKD_API_KEY` | 🟢 | — | API key declared in `slskd.yml` |
| `DOWNLOADS_DIR` | 🟢 | `/NAS/downloads` | Where slskd drops files (container path); also editable in Settings › Downloads (must stay slskd's folder) |
| `MUSIC_DIR` | 🟢 | `/NAS/Music` | Final library (must match Beets' `directory`) |
| `BEETS_CONFIG` | 🔧 | `/app/beets-config.yaml` | Beets config file |
| `TZ` | ⚪ | — | Time zone, for example `Europe/Paris` |

### Plex

| Variable | | Default | Purpose |
|---|---|---|---|
| `PLEX_URL` | ⚪ | — | For example `http://192.168.x.x:32400` (empty = no Plex) |
| `PLEX_TOKEN` | ⚪ | — | [Finding your Plex token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/) |
| `PLEX_SECTION_ID` | ⚪ | `4` | Music library number (shown in Plex's URL: `source=…`) |
| `PLEX_RESCAN_DELAYS` | 🔧 | `5000,10000,15000` | Delays (ms) between attempts to find a track in Plex for playlists |

### Jellyfin (instead of Plex)

Each library profile uses Plex, Jellyfin, Emby or Navidrome (Settings › Library). These variables are for the "Default" profile and the connection; the wizard and Settings fill them in too.

| Variable | | Default | Purpose |
|---|---|---|---|
| `MEDIA_SERVER` | ⚪ | `plex` | `jellyfin`: the "Default" profile uses Jellyfin |
| `JELLYFIN_URL` | ⚪ | — | For example `http://192.168.x.x:8096` |
| `JELLYFIN_API_KEY` | ⚪ | — | Jellyfin dashboard › API Keys › "+" |
| `JELLYFIN_LIBRARY_ID` | ⚪ | — | Music library ID (32 characters) |
| `JELLYFIN_USER_ID` | ⚪ | — | Owner of created playlists (empty = first admin) |
| `JELLYFIN_RESCAN_DELAYS` | 🔧 | `5000,10000,15000` | Like `PLEX_RESCAN_DELAYS`, for Jellyfin |

### Emby (instead of Plex)

Emby works exactly like Jellyfin (same API family, same code in MusicAmp): rescan after each import, playlists, the
player's library, liked tracks (Emby favourites), maintenance tasks.

| Variable | | Default | Purpose |
|---|---|---|---|
| `MEDIA_SERVER` | ⚪ | `plex` | `emby`: the "Default" profile uses Emby |
| `EMBY_URL` | ⚪ | — | For example `http://192.168.x.x:8096` |
| `EMBY_API_KEY` | ⚪ | — | Emby › Server settings › Advanced › API Keys › "New API Key" |
| `EMBY_LIBRARY_ID` | ⚪ | — | Music library ID (a number) |
| `EMBY_USER_ID` | ⚪ | — | Owner of created playlists (empty = first admin) |
| `EMBY_RESCAN_DELAYS` | 🔧 | `5000,10000,15000` | Like `PLEX_RESCAN_DELAYS`, for Emby |

### Navidrome (instead of Plex)

| Variable | | Default | Purpose |
|---|---|---|---|
| `MEDIA_SERVER` | ⚪ | `plex` | `navidrome`: the "Default" profile uses Navidrome |
| `NAVIDROME_URL` | ⚪ | — | For example `http://192.168.x.x:4533` |
| `NAVIDROME_USER` / `NAVIDROME_PASSWORD` | ⚪ | — | Navidrome account (owns the playlists; an admin can prefill folders) |
| `NAVIDROME_LIBRARY_ID` | ⚪ | — | Library number (1 if there's only one) |
| `NAVIDROME_RESCAN_DELAYS` | 🔧 | `5000,10000,15000` | Like `PLEX_RESCAN_DELAYS`, for Navidrome |

MusicAmp turns on Navidrome's "Report Real Path" setting for itself (real file paths, needed to find tracks) and checks it. If Settings › Library shows a warning: in Navidrome, profile icon › Players › "MusicApp" › turn on "Report Real Path", then "Check again".

### Telegram

| Variable | | Default | Purpose |
|---|---|---|---|
| `TELEGRAM_TOKEN` | ⚪ | — | Bot token from [@BotFather](https://t.me/BotFather) (`TELEGRAM_BOT_TOKEN` also works) |
| `TELEGRAM_ALLOWED_CHAT_IDS` | ⚪ | — | Allowed chat IDs, comma-separated. **Strongly recommended**; also settable in Settings › Security |

### Security (see [SECURITY.md](../SECURITY.md))

| Variable | | Default | Purpose |
|---|---|---|---|
| `AUTH_USER` | ⚪ | — | Site login username. Without it, the account is created in the wizard |
| `AUTH_PASSWORD` | ⚪ | — | Password (16+ characters recommended) |
| `AUTH_SECRET` | ⚪ | auto | Secret for the login page's anti-bot checks; otherwise created and kept in `data/settings.json` (sessions live in `data/sessions.json`) |
| `AUTH_REQUIRED` | ⚪ | — | `true`: MusicAmp refuses to run without a login, even if its settings are lost (set in the example files). `false`: no login, on purpose. Empty: a new install asks, an existing one doesn't change. See SECURITY.md, section 11 |
| `SESSION_DAYS` | ⚪ | `90` | How long "Remember me" lasts, 1 to 365 days |
| `TWO_FACTOR_KEY` | ⚪ | auto | Encryption key for two-factor sign-in, 32 characters or more. Otherwise created in `data/two-factor.key`. See SECURITY.md, section 10 |
| `AUTH_RESET` | ⚪ | — | `true`: forgotten password; login details from Settings are ignored (not deleted) and `AUTH_USER` / `AUTH_PASSWORD` are used. Remove it afterwards. See SECURITY.md |
| `TRUST_PROXY` | ⚪ | — | Number of reverse proxies in front of MusicAmp, usually `1`, or their addresses (`10.0.0.0/8`). Empty: none. See SECURITY.md, section 3 |
| `CSP_ENFORCE` | ⚪ | `true` | `false`: the CSP only reports instead of blocking |
| `PROXY_ALLOWED_HOSTS` | 🔧 | — | Extra domains allowed for covers / previews |

### Search sources

| Variable | | Default | Purpose |
|---|---|---|---|
| `BEATPORT_USERNAME` / `BEATPORT_PASSWORD` | ⚪ | — | Beatport account: search through the official API (more reliable), Beatport genres in electronic mode |
| `BRAVE_SEARCH_API_KEY` | ⚪ | — | [Brave Search API](https://api-dashboard.search.brave.com) key: Bandcamp results (Bandcamp's own search blocks bots). Also settable in the interface |
| `LASTFM_API_KEY` | ⚪ | — | [Last.fm API](https://www.last.fm/api/account/create) key, now reserved for paid Last.fm Pro accounts: a second source of similar artists for "Recommended for you" in the player. Without it, Deezer alone is used and everything works. Also settable in the interface |
| `SOUNDCLOUD_CLIENT_ID` | 🔧 | auto | Force a SoundCloud client_id (otherwise fetched automatically) |
| `BEATPORT_REFRESH_TOKEN` | 🔧 | — | Start from an existing refresh token instead of the password |
| `BEATPORT_CLIENT_ID`, `BEATPORT_API_BASE`, `BEATPORT_ACCOUNT_BASE`, `BEATPORT_TOKEN_FILE` | 🔧 | built in | Internal Beatport API settings |

### E-mail failure digest (also settable in the interface)

| Variable | | Default | Purpose |
|---|---|---|---|
| `SMTP_HOST` | ⚪ | — | Sending server, for example `smtp.gmail.com` |
| `SMTP_PORT` | ⚪ | `587` | `587` (STARTTLS) or `465` (direct TLS) |
| `SMTP_SECURE` | ⚪ | auto | `true` for direct TLS (automatic on port 465) |
| `SMTP_USER` / `SMTP_PASS` | ⚪ | — | Credentials (Gmail: an "app password") |
| `SMTP_FROM` | ⚪ | `SMTP_USER` | Sender, for example `MusicAmp <me@gmail.com>` |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | 🔧 | `true` | `false` to accept a self-signed certificate (not recommended) |

### Other

| Variable | | Default | Purpose |
|---|---|---|---|
| `SLSKD_AUTOSLEEP_GRACE_MS` | 🔧 | `180000` | Time (ms) with no visitor before slskd goes to sleep |
| `UPLOAD_MAX_MB` | 🔧 | (empty) | Maximum size of a file or archive uploaded from your computer, in MB. Usually chosen in the setup wizard or in Settings › Downloads (512 MB to 8 GB); when this variable is set, it takes priority and the setting is locked |
| `SETTINGS_FILE`, `DOWNLOAD_HISTORY_FILE`, `FAILURES_FILE`, `FAILURES_RESOLVED_FILE`, `LIBRARY_PROFILES_FILE`, `BATCH_FILE` | 🔧 | `data/…` | Data file locations |
| `PODCASTS_FILE` | 🔧 | `data/podcasts.json` | Podcast subscriptions (episodes go in `podcast-episodes/`, covers in `podcast-art/`, next to it) |

---

## 11. Updating

```bash
cd /opt/docker/musicamp
git pull
docker restart musicamp          # enough in most cases
# docker compose up -d --build   # only if the Dockerfile changed
```

New or updated dependencies install themselves at startup (the first start after an update can take a minute).

Then press **Ctrl + F5** in the browser. Before an update, copy `data/` with the container stopped (SECURITY.md, section 12). The `data/` folder (settings, history, failures) is never touched by an update; when a data format changes, MusicAmp migrates it on startup and keeps a copy of the old file.

---

## 12. Troubleshooting

| Symptom | Where to look |
|---|---|
| "Slskd offline" badge | `SLSKD_URL` must be the server's IP (not `localhost`); `SLSKD_API_KEY` must match `slskd.yml`; restart slskd after changing it |
| "slskd's API key is read-only", or sleep mode refused | Add `role: administrator` under the key in `slskd.yml` (needed since slskd 0.26.2), then restart slskd |
| Downloads finish in slskd but never arrive | slskd's downloads folder and `DOWNLOADS_DIR` must be the same folder on the server: see [Already running slskd?](#already-running-slskd) |
| Downloaded but not in the library | `docker logs musicamp`; check that `MUSIC_DIR` = Beets' `directory`, and write permissions on the NAS |
| Nothing shows up in Plex, Jellyfin, Emby or Navidrome | The server connection (Settings › Library, or `PLEX_*`, `JELLYFIN_*`, `EMBY_*`, `NAVIDROME_*`); the server's library folder must be `MUSIC_DIR` |
| Incomplete Navidrome playlists | Settings › Library: "Real paths turned off" warning? See the Navidrome section above |
| Nothing shows up in Jellyfin | Settings › Library › "Connection" (address, API key); the Jellyfin library folder must be the profile's folder; `[Jellyfin]` lines in the logs |
| Telegram bot doesn't answer | `TELEGRAM_TOKEN`; your chat ID in the allow-list (Settings › Security › Telegram) |
| No Beatport results | `docker exec musicamp node scripts/diag-beatport-api.js "daft punk"` |
| No Bandcamp results | `docker exec musicamp node scripts/diag-bandcamp.js "daft punk"` (needs a Brave Search key) |
| Offline music or episode downloads unavailable | The site must be opened over `https://` (see SECURITY.md, section 3) and not in a private window |
| "MusicAmp is locked" | See section 11 of [SECURITY.md](../SECURITY.md): nothing is erased |
| The container stops with "already running on this folder" | Two containers use the same `data/` folder: stop the other one. See SECURITY.md, section 15 |
| Forgot the site password | See "Recovering access" in [SECURITY.md](../SECURITY.md): nothing is erased |
