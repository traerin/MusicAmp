# Security

What the app does on its own (module `src/security.js`):

| Protection | Details |
|---|---|
| Login | A `/login` page in MusicAmp's style protects **everything**: pages, API, logs, Socket.IO. No browser grey box and no "Basic" auth header; other apps use API keys instead (section 8). |
| Sessions | Stored on the server (`data/sessions.json`, only a hash of the token is kept). Cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` over HTTPS. "Remember me" lasts 90 days; otherwise it's a browser session that also ends after 12 hours of inactivity. List and sign out devices in Settings › Security › Signed-in devices. Changing the password signs out every session. |
| Login attempts | Same message whether the username exists or not; the delay grows with each failure (0.5 s up to 8 s); from the 3rd failure, a self-hosted anti-bot check (proof of work, no third party, no tracking); the address is blocked after 10 failures in 15 minutes. |
| Locked-down proxies | `/api/cover`, `/api/proxy/*`, `/api/soundcloud/preview`, `/api/metadata` and the Telegram bot only reach known music sites over HTTPS, never your local network (the address is checked again when connecting and on every redirect). Relayed content is sandboxed (no scripts). The podcast image relay accepts images only and refuses local addresses. |
| Errors | Responses never include technical details (stack traces, paths); those go to the logs. |
| Podcasts | A feed, its covers and its episodes can't make the server call your local network. The only exception is the host you typed yourself when adding the feed. Conversion only reads audio files, never playlists or other addresses. |
| Files from Soulseek | A remote folder or file name containing `..` is refused, and cleanup never goes outside the downloads folder. |
| CSRF | Another site can't start a download using your session. |
| Rate limits | Per IP: 240 requests/min (API), 600/min (covers, previews), 60/min (Soulseek). Playback, already signed in, only has a safety cap of 3,000/min so music never cuts out. Each group is counted separately: a long list of covers never blocks anything else. |
| Headers | nosniff, no framing, no-referrer, HSTS (over HTTPS), Content Security Policy. |
| Telegram | Allow-list of chat IDs. |

## 1. Variables to add (docker-compose, `environment` section of the musicamp service)

```yaml
      - AUTH_USER=your_username
      - AUTH_PASSWORD=a_long_unique_password           # 16+ characters
      - AUTH_SECRET=a_long_random_string               # openssl rand -hex 32 (optional: signs the anti-bot checks)
      - TRUST_PROXY=1                                  # only behind a reverse proxy (see section 3)
      - TELEGRAM_ALLOWED_CHAT_IDS=123456789            # your Telegram ID (see section 2)
```

Without `AUTH_USER` / `AUTH_PASSWORD`, the app starts **with no login** and says so in the logs.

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

- These stay in docker-compose and can't be changed from the page: `TRUST_PROXY`, `AUTH_SECRET`, `TELEGRAM_TOKEN`.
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
