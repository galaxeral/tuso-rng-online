# Tuso RNG — web deployment

This is the browser/multiplayer build of Tuso RNG v1.8.8. It runs the real
Node.js + Socket.IO game server, so accounts, rolls, inventory, trading, chat
and auctions all work. The desktop installer is still distributed from the
GitHub release.

The production site is **https://tusorng.netlify.app**.

## How it runs on Netlify

Netlify's **Server** feature (Early Access) keeps a Node.js process alive while
players are connected and supports WebSocket connections. The entry point is
`netlify/server/index.js`; it restores the database and then requires the
normal `index.js` game server.

Static files in `public/` are served by Netlify's CDN first. Requests that are
not files (Socket.IO, `/api/*`, `/version.json`) go to the Node server.

Netlify Server requires **Node.js 24 or later**, which `netlify.toml` and
`.nvmrc` set. There is no separate build step; `npm install` installs the game
and Netlify platform packages.

### Connect the existing site

1. Open the **tusorng** project in Netlify.
2. **Project configuration → Build & deploy → Link repository**.
3. Choose GitHub and select **`galaxeral/tuso-rng-online`**, branch `main`.
4. Keep the settings from `netlify.toml`:
   - Build command: `npm install`
   - Publish directory: `public`
   - Node version: `24`
5. Under **Project configuration → Environment variables**, add:

   ```
   TUSO_DB_KEY=19440ec8cf13655b7cd3979015db5b91fefc183f57b507f813cc583ef0fe8731
   ```

6. Trigger a deploy. The log should mention bundling a server, and the site
   should open the game at `https://tusorng.netlify.app`.

Until `TUSO_DB_KEY` is set the game still runs, but accounts are stored only in
the instance's temporary filesystem and disappear when it sleeps.

## Persistence

The server keeps `database.json` locally for the current instance and writes an
AES-256-GCM encrypted copy to a site-wide **Netlify Blobs** store named
`tuso-rng-db`. On a cold start it restores that snapshot before accepting
connections. Writes are throttled to one per five seconds, plus a final flush
when Netlify shuts the instance down.

If a snapshot exists but cannot be read, cloud writes are disabled for that
process, so a temporary network error cannot overwrite good data with an empty
database.

The GitHub Actions workflow is now **manual**. Run
**Actions → Manual database backup → Run workflow** to copy the current
encrypted snapshot to the `db-backup` branch as an off-site backup. It is not
scheduled, because waking the server every ten minutes would use up the free
plan's server credits.

## Free-plan notes

Netlify's Free plan includes 300 credits per month and never asks for a card.
Server compute costs 3 credits per GB-hour, so the 1 GB instance can run for
about 100 hours per month before the project pauses until the next cycle. An
idle server stops after five minutes without requests, so only active play
uses credits. If the site becomes busy enough to exhaust the allowance, the
site pauses instead of charging anything.

## Local run

```sh
npm install
npm start
```

The server listens on `PORT` or `13520`. Without `TUSO_DB_KEY` it behaves like
the desktop build and uses a plain local `database.json`.
