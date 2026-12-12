# Tuso RNG — web deployment

This is the browser/multiplayer build of Tuso RNG v1.8.8. It runs the real
Node.js + Socket.IO game server, so accounts, rolls, inventory, trading, chat
and auctions all work. The desktop installer is still distributed from the
GitHub release.

## Deploy on Enzonic Deploy (free, no card)

Enzonic Deploy gives the project a free `*.enzonic.dev` HTTPS address. The free
server mode allows one 512 MB instance and sleeps after 15 minutes without
requests; the backup workflow below pings it every 10 minutes, which keeps it
awake.

1. Create an account at <https://deploy.enzonic.com> (GitHub sign-in works).
2. Install the Enzonic GitHub App and select this repository.
3. Create a project from the repository. The builder detects Node.js and uses
   `npm install` / `npm start`.
4. Add the environment variable `TUSO_DB_KEY` with the long random key from the
   deployment notes. It must stay secret and is not stored in this repository.
5. Deploy. Open the generated `*.enzonic.dev` URL.

Optional: set `TUSO_DB_RESTORE=always` to force a restore from the cloud
snapshot on every boot. Leave it unset normally so a still-running instance
keeps its newer local database.

## Persistence on the free plan

The free filesystem is ephemeral, so `database.json` is snapshotted into
`database.json.enc` with AES-256-GCM. A GitHub Actions workflow runs every ten
minutes, wakes the service, downloads the encrypted snapshot, and force-pushes
it to the `db-backup` branch. On boot, `index.js` restores and decrypts that
snapshot before the server starts.

- `TUSO_DB_KEY` — encryption passphrase (host environment only)
- `TUSO_DB_BACKUP_URL` — optional override for the raw snapshot URL
- Without `TUSO_DB_KEY`, the server uses a plain local `database.json` exactly
  like the desktop install.

The workflow needs the repository variable `TUSO_APP_URL` set to the deployed
URL (for example `https://tuso-rng-online.enzonic.dev`). Until it is set, the
workflow is skipped.

## Local run

```sh
npm install
npm start
```

The server listens on `PORT` or `13520`.
