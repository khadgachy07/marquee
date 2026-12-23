# Marquee — a Netflix-style web client for Jellyfin

A fast, self-hosted Jellyfin front end you run on your own Ubuntu server.
No build step and no framework: plain ES modules served by nginx, plus `hls.js` for adaptive streaming.

## Features

**Browsing**
- “Who’s watching?” profile picker (Jellyfin public users), with password sign-in where needed
- A full-bleed hero billboard with logo art, plus rows for Continue Watching, Next Up, My List,
  New in each library, Top 10, Because You Watched, genres, and Hidden Gems
- Hover cards that expand after a short delay, like Netflix’s, with play, add-to-list, match %, rating and genres
- A detail page with season picker, episode list showing watch progress, More Like This, cast and genres
- **Remove from Continue Watching** (✕ on the hover card or title page) clears the resume point without marking it watched
- Movies and TV Shows pages with a genre filter, a My List page, and live search (titles, people, genres)
- Rows load lazily, images fade in, and skeletons shimmer while content loads. The layout adapts down to phones.

**Player**
- Uses direct play whenever your browser can decode the file. A device profile is built from what the browser
  actually supports (H.264/HEVC/AV1/VP9, AAC/AC3/EAC3/Opus/FLAC, HDR).
- Otherwise it falls back to Jellyfin HLS (fMP4 or TS) with automatic recovery. If direct play fails, it
  retries as a transcode by itself.
- Resumes where you left off and syncs progress back to Jellyfin every 10 s and on pause, seek and exit
- **Skip Intro / Recap** buttons (Jellyfin 10.10+ media segments)
- **Next Episode** card with a countdown at the credits, and autoplay
- **Trickplay** thumbnail previews on the seek bar (Jellyfin 10.9+)
- Audio-track switching, subtitles in a Netflix style (text subs are rendered by the app, image subs are burned in),
  and quality caps
- Playback speed (0.5×–1.5×) and Fit / Fill screen, in the ⚙ menu
- An episodes panel, picture-in-picture, fullscreen, and lock-screen / media-key controls (Media Session)
- Keyboard: `Space`/`K` play · `←`/`→` ±10 s · `↑`/`↓` volume · `M` mute · `F` fullscreen · `N` next episode ·
  `S` skip intro · `C` cycle subtitles · `0–9` jump to 0–90 % · `Esc` back

Requires **Jellyfin 10.9 or newer** (10.10+ is needed for Skip Intro).

---

## Install on Ubuntu — Docker (recommended)

```bash
# on the server
git clone <this repo> marquee   # or copy the folder over
cd marquee
cp .env.example .env            # edit if needed
docker compose up -d --build
```

Open `http://<server-ip>:8099`.

### Pointing it at Jellyfin

Marquee serves the app *and* reverse-proxies Jellyfin under `/jellyfin/`. Because everything comes from one origin,
there are no CORS or mixed-content problems. Set `JELLYFIN_URL` in `.env` to the address the container can reach:

| Where Jellyfin runs | `JELLYFIN_URL` |
|---|---|
| Installed directly on the same Ubuntu host (apt/deb) | `http://host.docker.internal:8096` (default) |
| In Docker, same host, published on port 8096 | `http://host.docker.internal:8096` |
| In Docker, same compose network | `http://jellyfin:8096` (uncomment the `networks:` block in `docker-compose.yml`) |
| Another machine | `http://192.168.1.50:8096` |

If you set a **Base URL** in Jellyfin (Dashboard → Networking), include it: `http://host.docker.internal:8096/jellyfin`.
Don’t add a trailing slash.

After you change `.env`, run `docker compose up -d` again.

## Install on Ubuntu — no Docker (system nginx)

```bash
sudo ./deploy/install-nginx.sh
# or customise:
sudo JELLYFIN_URL=http://127.0.0.1:8096 PORT=8099 ./deploy/install-nginx.sh
```

This copies `web/` to `/var/www/marquee`, writes `/etc/nginx/sites-available/marquee` and reloads nginx.
Run it again after you pull updates.

---

## Recommended Jellyfin settings

- **Trickplay** (seek-bar thumbnails): Dashboard → Libraries → *your library* → enable *Trickplay image extraction*,
  then run the *Generate Trickplay Images* scheduled task.
- **Skip Intro**: Jellyfin 10.10+ exposes media segments. Install the *Intro Skipper* plugin (or another segment
  provider) and let it scan. Marquee shows the button automatically when segments exist.
- **Logos and thumbs** make the UI look much more like Netflix. Make sure the TMDb/Fanart image fetchers are enabled for
  your libraries, then *Refresh metadata → Replace missing images*.
- **Hardware transcoding** (Dashboard → Playback) keeps fallbacks smooth when a browser can’t direct-play a file.
- Optional: add the Docker bridge subnet (e.g. `172.17.0.0/16`) to Networking → *Known proxies* so Jellyfin logs
  real client IPs.

## HTTPS / remote access

Put Marquee behind whatever you already use (Caddy, Nginx Proxy Manager, Traefik, Cloudflare Tunnel, Tailscale) and
point that proxy at `http://<server>:8099`. Marquee needs no other changes, because Jellyfin traffic already goes
through it.

## Configuration

`web/config.js` (generated from `MARQUEE_SERVER_URL` in Docker):

```js
window.MARQUEE_CONFIG = { serverUrl: '/jellyfin' };  // or a direct URL like 'http://192.168.1.50:8096'
```

Users can also choose “Change server” on the profile screen. That choice is saved in the browser.

## Troubleshooting

- **“Couldn’t reach your Jellyfin server”**: from the server, run `docker exec marquee wget -qO- $JELLYFIN_URL/System/Info/Public`.
  If that fails and Jellyfin runs on the host, a firewall may be blocking Docker → host traffic. One fix:
  `sudo ufw allow from 172.16.0.0/12 to any port 8096`.
- **Everything transcodes**: open the ⚙ menu during playback. It shows the play method and Jellyfin’s transcode reason.
  MKV files remux to HLS in Chrome and Firefox (cheap, with no re-encoding); that’s expected.
- **No profiles shown**: Jellyfin hides users with Dashboard → Users → *Hide this user from login screens*. Use
  **Sign in** to type a username instead.

## Project layout

```
web/                 the app (static files)
  js/api.js          Jellyfin API client
  js/profile.js      browser capability detection → Jellyfin DeviceProfile
  js/player.js       video player (hls.js / direct play, tracks, trickplay, segments, next up)
  js/components.js   cards, rows, hover previews, hero
  js/views/          home/browse, detail modal
  js/app.js          shell, routing, profiles/login, search, My List
  css/app.css
nginx/               nginx template (static + /jellyfin proxy)
docker/              container startup hook
deploy/              bare-metal install script
tests/               browser tests, with a small stand-in for Jellyfin
```

## Tests

```bash
npm test
```

Runs the real app in headless Chrome against a stand-in Jellyfin server with made-up titles, so it never touches your
library. It takes about a minute. You need Node 22 or newer, Google Chrome or Chromium (set `CHROME_PATH` if it isn't
found) and ffmpeg, which generates the test video on the first run. There is nothing to `npm install`.

To run one file: `node --test tests/player.test.mjs` (after a first `npm test`). A failing check leaves a screenshot in
`tests/.output/failures/`.

GitHub runs the same tests on every push to `main` and every pull request, and keeps the screenshots of a failed run.

## License

[MITNA-1.0](LICENSE) (MIT + No Anthropic): MIT terms for everyone except Anthropic, PBC and the other parties excluded in Section 2.
The bundled `web/vendor/hls.min.js` keeps its own [Apache-2.0 license](web/vendor/hls.LICENSE.txt).
