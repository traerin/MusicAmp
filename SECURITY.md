# Security

What the app does on its own (module `src/security.js`):

| Protection | Details |
|---|---|
| Login | A `/login` page in MusicAmp's style protects **everything**: pages, API, logs, Socket.IO. No browser grey box and no "Basic" auth header; other apps use API keys instead (section 8). |
| Sessions | Stored on the server (`data/sessions.json`, only a hash of the token is kept). Cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` over HTTPS. "Remember me" lasts 90 days (`SESSION_DAYS`, 1 to 365); otherwise it's a browser session that also ends after 12 hours of inactivity. List and sign out devices in Settings › Security › Signed-in devices. Changing the password signs out every session. Signing out a device also closes its live connections (downloads, logs) and the track it is playing. |
| Two-factor sign-in | Optional. A six-digit code shown by an authenticator app, on top of the password, with 10 one-time recovery codes. Off until you turn it on. See section 10. |
| Passkeys | Optional. Sign in with a fingerprint, a face or the device's screen lock, without the password or the code. See section 10. |
| Caching | Login, sessions, settings and logs are never cached (`no-store`), errors included. The rest of the API is never kept by a shared proxy (`private`). |
| Fails closed | If the saved login is lost, or the login or two-factor data can't be read, the site locks instead of opening. See section 11. |
| New installs | Nobody gets in before an account is created with the code shown in the logs, unless you choose to run without a password. |
| No password | Still possible, at home. The site then shows a banner, which can't be hidden when it's opened through an internet address. |
| Login attempts | Same message whether the username exists or not; the delay grows with each failure (0.5 s up to 8 s); from the 3rd failure, a self-hosted anti-bot check (proof of work, no third party, no tracking); the address is blocked after 10 failures in 15 minutes. |
| Locked-down proxies | `/api/cover`, `/api/proxy/*`, `/api/soundcloud/preview`, `/api/metadata` and the Telegram bot only reach known music sites over HTTPS, never your local network (the address is checked again when connecting and on every redirect). Relayed content is sandboxed (no scripts). The podcast image relay accepts images only and refuses local addresses. |
| Secrets on disk and in logs | Files that can hold a secret are `0600`, including those left by older versions. Known keys, tokens and passwords are masked in the console and on the Logs page. |
| Errors | Responses never include technical details (stack traces, paths); those go to the logs. |
| Podcasts | A feed, its covers and its episodes can't make the server call your local network. The only exception is the host you typed yourself when adding the feed. Conversion only reads audio files, never playlists or other addresses. |
| Files from Soulseek | A remote folder or file name containing `..` is refused, and cleanup never goes outside the downloads folder. |
| CSRF | Another site can't start a download using your session. |
| Rate limits | Per IP: 240 requests/min (API), 600/min (covers, previews), 60/min (Soulseek). Playback, already signed in, only has a safety cap of 3,000/min so music never cuts out. Each group is counted separately: a long list of covers never blocks anything else. |
| Headers | nosniff, no framing, no-referrer, HSTS (over HTTPS), Content Security Policy. |
| Telegram | Allow-list of chat IDs. On a new install, an empty list means nobody. |
| Container | Runs with only two of Docker's rights, or as an ordinary user. See section 14. |
| One server per folder | A second MusicAmp on the same `data/` folder refuses to start. See section 15. |

## 1. Variables to add (docker-compose, `environment` section of the musicamp service)

```yaml
      - AUTH_USER=your_username
      - AUTH_PASSWORD=a_long_unique_password           # 16+ characters
      - AUTH_REQUIRED=true                             # never run without a login, even if the settings are lost
      - AUTH_SECRET=a_long_random_string               # openssl rand -hex 32 (optional: signs the anti-bot checks)
      - TRUST_PROXY=1                                  # only behind a reverse proxy (see section 3)
      - TELEGRAM_ALLOWED_CHAT_IDS=123456789            # your Telegram ID (see section 2)
```

`AUTH_USER` and `AUTH_PASSWORD` are optional: without them, the account is created in the browser on the first visit, with the code from the logs.

`AUTH_REQUIRED` has three values:

| Value | What it does |
|---|---|
| `true` (in the example files) | MusicAmp never runs without a login. If its settings are lost or the `data/` volume isn't mounted, it locks. |
| `false` | No login, on purpose, for a home network nobody else can reach. An account set in Settings or docker-compose is still asked for. |
| empty | A new install asks for an account or "no password". An existing install doesn't change. |

## 2. Telegram: finding your chat ID

The easy way: send your bot a message, then open Settings (gear icon) › Security › Telegram. Your chat appears under "Recent chats" with an "Add to list" button (see section 7).

Without the Settings page: set `TELEGRAM_ALLOWED_CHAT_IDS=0` (a dummy value), restart, message the bot, then read the logs:
`⛔ [TELEGRAM] Message ignored: chat 123456789 …`. Replace the `0` with that number and restart.

## 3. HTTPS: required if the site is on the internet

Over plain HTTP, your password travels in clear text. Put an HTTPS reverse proxy in front (Nginx Proxy Manager, Caddy, Traefik) and only open ports 80/443 to it, never 3000. With Caddy:

```
music.your-domain.com {
    reverse_proxy musicamp:3000
}
```

**Tell MusicAmp about the proxy** with `TRUST_PROXY=1` (the number of proxies in front of it: 2 if Cloudflare is in front of yours). Two things depend on it: the limit on sign-in attempts, which is per address, and the `Secure` flag of the cookie.

- Left out: every visitor seems to come from the proxy, so one person's wrong passwords block everyone for 15 minutes. Settings › Security and the logs tell you.
- Set with no proxy in front, or with port 3000 also reachable directly: a visitor can pretend to come from another address. Only expose the proxy.
- `true` counts as 1. An invalid value is ignored and reported.

WebSockets work without extra settings. In Nginx Proxy Manager, tick "Websockets Support" and "Force SSL".

Better still: expose nothing and go through a VPN (WireGuard, Tailscale).

HTTPS matters at home too. Browsers only allow installing the player (`/player`) as an app, keeping covers on the device, and **offline music and podcast episodes** on an `https://` address (or `localhost`, on the machine itself). On `http://192.168.x.x:3000` those features are unavailable; the player says so where it matters (the "On this device" page, the greyed-out download button on episodes).

## 4. Content Security Policy

It **blocks** by default: the browser refuses any script, style, image or connection that doesn't come from the app. If a page breaks (a plugin or theme loading something from elsewhere), switch it to "report only" in Settings › Security (or `CSP_ENFORCE=false`): violations then show in the browser console without blocking anything. A choice saved in Settings wins over the variable.

## 5. Extra sites allowed for covers, previews and links

`PROXY_ALLOWED_HOSTS=example.com,other.org` (subdomains included).

## 6. Outside the app (check on your server)

- Don't forward ports for Proxmox, slskd, qBittorrent, Plex, Jellyfin, Navidrome…: each should sit behind the reverse proxy with authentication, or behind the VPN.
- Docker: don't mount `/var/run/docker.sock`, keep containers updated, run `npm audit` now and then.
- Back up `data/` with the container stopped, and keep the backups private: see section 12.
- Keep keys (`SLSKD_API_KEY`, `PLEX_TOKEN`, `JELLYFIN_API_KEY`, `NAVIDROME_PASSWORD`, Telegram token) in a read-only `.env` file, outside any repository.

## 7. Settings page (gear icon in the header)

**Security** tab: login username and password, allowed Telegram IDs, CSP mode, extra allowed sites. **Cache** tab: how long unused covers are kept, cleanup frequency, a "Clean now" button.

- Changes apply **immediately**, no restart.
- They're saved in `data/settings.json` (inside the project folder, so they persist) and **take precedence over docker-compose**. "Back to docker-compose" (or "Remove this setting") clears the page setting and restores the environment variable.
- The password is only stored as a hash (scrypt), never in clear. Changing or removing the login requires the current password; changing the password signs out other devices.
- Forgot your password? See "Recovering access" below. Don't delete `data/settings.json`: it holds all your other settings too.

### Recovering access (forgotten password)

Everything happens on the server and nothing is erased:

1. In docker-compose (`environment` section of musicamp), set a temporary username and password and turn on recovery:
   ```yaml
         - AUTH_USER=your_username
         - AUTH_PASSWORD=temporary_password
         - AUTH_RESET=true
   ```
2. `docker compose up -d musicamp`. The logs show "AUTH_RESET active". Login details from the Settings page are then **ignored** (not deleted), and every open session is closed.
3. Sign in with the temporary details, then choose your new password in Settings › Security.
4. Remove the `AUTH_RESET=true` line (and the temporary password if you don't want to keep it), then restart the container. The new password applies.

`AUTH_RESET` replaces the password only. If two-factor sign-in is on, the code is still asked for (lost phone: section 10).

- These stay in docker-compose and can't be changed from the page: `TRUST_PROXY`, `AUTH_SECRET`, `AUTH_REQUIRED`, `SESSION_DAYS`, `TWO_FACTOR_KEY`, `TELEGRAM_TOKEN`.
- Telegram: with an empty list, the bot answers nobody, except to give an unknown chat its ID once. "Open to everyone" is a separate checkbox. An install that already had an open bot keeps it, with a warning.
- With the login turned off, **anyone who can reach the site can change these settings**: turn it on before exposing the site.

## 8. API keys (access for other apps)

Settings › Security › "Access for other apps" creates keys for the `/api/ext/v1` API (for example the MusicAmp browser extension, a separate project):

- A key can only **search** and **request downloads** (filed in the chosen profile): no settings, no deletion, no history.
- It's sent in the `Authorization: Bearer …` header, never in the URL. The server only keeps its hash (SHA-256) and shows it once.
- It's meant for another app (server to server, or the browser extension, which keeps it in local storage). Never put it in a web page or a public script.
- Use **one key per app or browser**, so you can revoke one without touching the others.
- The player's "Find online" uses the same routes with your session (`/api/player/online`), no key needed.
- Deleting a key cuts access right away. The last-used date is shown.

## 9. Dependency advisories (`npm audit`)

Versions are pinned in `package-lock.json`. The image is built from it (`npm ci`), and at every start `scripts/ensure-deps.js` compares what is installed with it and updates what differs. That second step matters when the project folder is mounted as `/app`: the folder's own `node_modules` is then used, not the image's, and before this check a security update in the lock file was not applied there. After a `git pull`, a restart is enough.

A few advisories currently have **no fix available by upgrading**: they are in the HTML parser that `cheerio` depends on (`parse5`, `css-what`, `domutils`, `htmlparser2`…), and `cheerio` is already at its latest version. They are all denial-of-service only (a deliberately huge or deeply nested HTML page makes the parser slow or crash — no data is exposed). In MusicAmp the only pages parsed with `cheerio` are Bandcamp search results and the OpenGraph tags of a pasted link, both fetched with a 5 MB size cap, and the link path is restricted to the same allow-list as the rest of the server (section 5). On a single-user, authenticated, self-hosted install the practical risk is low; the advisories will clear on their own once the parser ships patched versions.

## 10. Two-factor sign-in

Settings › Security › Two-factor sign-in. Enter your password, scan the QR code with an app (Aegis, 2FAS, Google Authenticator, 1Password…), type the first code. Nothing changes until that first code is correct. Then keep the 10 recovery codes somewhere other than that phone.

- Every other device is signed out and has to sign in with a code. "Remember me" still works, so you aren't asked every day.
- Each code works once, even after a restart. After 5 wrong codes with the right password, codes are refused for 5 minutes, then 10, 20… up to an hour. Recovery codes still work meanwhile.
- Changing the login, the phone or the recovery codes, or turning it off, needs the password **and** a code.
- **Not covered by the code:** API keys (section 8) and the Telegram bot. They have their own limits. Delete keys you no longer use, and fill in the list of allowed Telegram chats.
- **The server's clock matters.** A code never works twice, even if the clock goes back. If the clock ran ahead and was then corrected, codes are refused until that later date: sign in with a recovery code, then Change phone. Settings and the logs say so. Keep the server's clock synchronised (NTP, on by default on most systems).

### Where the secret is kept

`data/two-factor.json` holds the secret encrypted (AES-256-GCM). The key is in a separate file, `data/two-factor.key`. Someone who gets **both** can make codes, so keep them apart in your backups, or keep the key out of `data/`:

```yaml
      - TWO_FACTOR_KEY=a_long_random_string            # openssl rand -hex 32, 32 characters or more
```

You can add it later: the secret is encrypted again at the next sign-in, and `data/two-factor.key` can then be deleted.

**If you lose the key** (file or variable), the secret can't be read: sign-in is refused, it never falls back to the password alone. Put the key back, or run the reset command below. A backup of `data/` without the key is safe to store, but can't restore two-factor sign-in by itself.

### Lost phone

1. Sign in with a recovery code, then Settings › Security › Change phone (it asks for a second recovery code).
2. No recovery code left: on the server, run

   ```bash
   docker exec musicamp node scripts/two-factor-reset.js --yes
   ```

   It turns two-factor sign-in off, removes every passkey and signs out every device, without a restart. The password is still required. Access to the server is what proves it's you. Turn it on again right after.

**Signing in takes two screens:** the password first, then the code. Nothing on the first screen says whether two-factor sign-in is on. Someone who has the right password does see the second screen, so they know it's right: the logs then say "Correct password from …, code requested". If that wasn't you, change your password.

### Passkeys

Settings › Security › Passkeys. Enter your password (and a code, if two-factor sign-in is on), then let your device create the passkey. The sign-in page then shows "Sign in with a passkey".

- Passkeys need an **https address with a domain name**: that's a browser rule. Nothing is offered on `http://192.168.x.x:3000`. A passkey only works on the domain where it was added, so a look-alike site can't use it.
- **Keep two-factor sign-in on.** The password still opens the site, and the code is what protects it. With a passkey you are never asked for either.
- A passkey replaces the password **and** the code. It proves the device and the person at once: the fingerprint, face or screen lock is required every time, and never leaves the device. The password keeps working.
- Removing one needs the password (and a code), and signs out the devices that used it. Delete it from your device or password manager too.
- Changing the password doesn't remove passkeys. If someone else may have had access to your account, check the list.
- While `AUTH_RESET=true` is set, passkeys are off. Turning the login off removes them, and so does the reset command above.
- `data/passkeys.json` only holds public keys: a copy of it doesn't let anyone in. If it is lost or damaged, passkeys stop working and the password is asked for.

## 11. "MusicAmp is locked"

The site answers 503 with this message when a login is expected but none can be used:

| Message | Cause | What to do |
|---|---|---|
| The settings are lost | `data/settings.json` is missing, empty or damaged while this install had a login. A damaged file is kept next to it (`settings.json.illisible-…`). Often a `data/` volume that isn't mounted, or a partial restore. | Check the volume and restore the file. Otherwise add `AUTH_USER` and `AUTH_PASSWORD` to docker-compose. Restart, sign in, and save a new login in Settings. |
| `AUTH_REQUIRED` is on but no login is set | No credentials in Settings or docker-compose. | Add `AUTH_USER` and `AUTH_PASSWORD`, restart. |
| The login is gone from docker-compose | `AUTH_USER` / `AUTH_PASSWORD` were removed, and no account is saved in Settings. | Put them back, restart. To really run without a login: `AUTH_REQUIRED=false` (turn two-factor sign-in off first). |
| Two-factor sign-in is unavailable | `two-factor.json` or its key is missing, damaged or can't be written (full disk). The reason is in the logs. | Free some space, restore both files, or run the reset command above. |

`data/install.json` is how MusicAmp tells a lost file from a first install. It only says whether this install has a login. It holds no secret: don't delete it. If the whole `data/` folder is lost, the setup page comes back, and it needs the code from the logs.

## 12. Backup, restore, and going back to an older version

**Backup.** Stop the container, copy the whole `data/` folder, start again. Keep `data/two-factor.key` somewhere else than the rest, or use `TWO_FACTOR_KEY`. Anyone with a backup has your service keys.

**Restore.** Stop the container, put the whole folder back rather than single files, start again. Used codes, sign-ins and passkeys from that day come back too: change the password afterwards if the backup may have been seen.

**Going back.** Nothing in `data/` needs converting, in either direction.

- A version with two-factor sign-in keeps asking for the code.
- **Version 2.2 before two-factor sign-in, and anything older, ignores it and asks for the password only.** Before going back that far, close access from the internet, or choose a long new password. When you come back to this version, two-factor sign-in is on again.
- Older versions don't know `data/install.json`, and open the site if the settings are lost. Keep `AUTH_USER` and `AUTH_PASSWORD` in docker-compose while you use one.

Put the previous program files back, keep `data/`, restart. If your reverse proxy keeps a cache, empty it when you change version, either way.

## 13. Security tests

| Command | What it does |
|---|---|
| `npm run test:security` | Starts throwaway servers with made-up accounts and checks all of the above: login, codes, replays, parallel sign-ins, partial writes, a kill at each write, a clock that goes back, lost settings, setup, passkeys, caching, permissions, logs, restore. About 3 minutes. |
| `npm run test:mutations` | Removes one protection at a time in a copy: a test must then fail. About 5 minutes. |
| `npm test` | Every test. |

They need no network and no real server. They run on every push (`.github/workflows/tests.yml`), on Node 22 and 24, with a build of the Docker image.

## 14. Rights of the container

The example files drop all of Docker's rights except two:

```yaml
    cap_drop:
      - ALL
    cap_add:
      - DAC_OVERRIDE                       # write in folders that belong to another user
      - FOWNER                             # set the rights and dates of those files
    security_opt:
      - no-new-privileges:true
```

You can add this to an existing docker-compose file. Files are created as before, and `docker compose up -d` is enough.

**Without any right, as an ordinary user.** Safer still, if the same user owns the music, the downloads and the MusicAmp folder:

```yaml
    user: "1000:1000"                      # owner of your folders: id -u and id -g
    cap_drop:
      - ALL
    environment:
      - HOME=/app/data/home                # Beets needs a folder it can write in
```

On an existing install, give the folder to that user first, with the container stopped: `sudo chown -R 1000:1000 data` (and `node_modules` if the project folder is mounted as `/app`).

## 15. One server per data folder

Two MusicAmp on the same `data/` folder would overwrite each other's settings, and a code could work twice. The second one stops and says why. After a crash, nothing to clean up: the next start takes over.

This works between containers on one server. It doesn't between two machines sharing a network folder, nor where local sockets aren't available (some network shares, Docker Desktop): don't do it there.

## 16. Guarantees to keep

Every change to the code must keep these true. Each has a test.

1. Nobody reads or changes anything without a session or an API key, unless the owner chose to run without a login.
2. Losing, damaging or emptying a file never opens the site. If MusicAmp can't tell, it locks and says what to do on the server.
3. A new install opens for nobody before its owner has used the code from the logs.
4. A passkey only counts if the device checked the person, on the domain where it was added, and each answer works once. A two-factor code is accepted only once it is written to disk as used. Once, whatever happens: restart, parallel sign-ins, clock going back.
5. Turning two-factor sign-in on or off, interrupted at any point, never leaves it half done.
6. A closed session stays closed, and its live connections close with it.
7. The owner can always get back in from the server, without losing data. No lock is permanent.
8. A stranger's wrong passwords only block their own address, for a limited time.
9. No secret in the logs, in an API answer or in a cache. Files holding secrets are `0600`.
10. An update never signs everyone out, changes a choice or opens an install. Anything less safe that stays open is shown to the owner.
