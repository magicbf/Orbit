# Orbit 10: Deployment

## Revision (2026-12-13): one container on the owner's web hosting

The owner deploys on their existing hostcreators.sk **web hosting**, not a VPS. Its WebAdmin offers a beta "Docker
kontajner" for a Git app: it builds one Dockerfile from the repository (working folder, Dockerfile path, container port,
Docker volumes, environment variables), and PostgreSQL 17/18 databases are created in WebAdmin. The host puts its own
HTTPS proxy in front. That replaces the Compose + Caddy design below:

- **One image, `/Dockerfile`:** builds the whole workspace, builds the web app for the same origin (empty
  `VITE_ORBIT_API`), and runs the server on port 3000 as the `node` user. Defaults: `ORBIT_WEB_DIR`,
  `ORBIT_BLOB_DIR=/data/blobs`, `ORBIT_TRUST_PROXY=1`. The owner sets `DATABASE_URL` and `ORBIT_MASTER_KEY`.
- **The server serves the web app** when `ORBIT_WEB_DIR` is set (`apps/server/src/web.ts`): any GET/HEAD outside
  `/v1/` that no route matches gets the file or `index.html`, with the `headers.md` headers and cache table. The CSP
  header is the `<meta>` policy from `index.html` plus `frame-ancestors 'none'`, so the two cannot drift.
- **No Caddy, no setup script:** the host terminates HTTPS. The master key is made with one `openssl` line.
- **`deploy/docker-compose.yml`** is only for local testing (the image plus PostgreSQL 17). **`deploy/smoke.sh`** checks a
  running instance. CI runs both, plus a restart-persistence check and a check that no secret reaches the logs.
- **Guide:** `docs/deploy.md`, written for the WebAdmin fields.
- **Known limit:** `ORBIT_TRUST_PROXY=1` trusts one proxy; if the container's external port is reachable directly, client
  addresses could be faked. The guide says so.

The text below is the original design, kept for the record.

---

## Intent

The owner wants to run Orbit for real, so that people can open the web app in a browser and chat. It runs on the
owner's own server, with their own domain, hosted at hostcreators.sk. Today the server, the database and the web app
are started by hand for tests only. Success: on a fresh server, a domain pointing at it plus three commands
(`git clone`, `./deploy/setup.sh <domain>`, `docker compose up -d`) give a working Orbit at `https://<domain>`, and
it survives a reboot.

## Goals

- One `docker-compose.yml` that runs Postgres 16, the Orbit server and Caddy.
- Caddy serves the web app and forwards the API on the same domain, with HTTPS certificates obtained automatically.
- A setup script that writes the secrets file once and never prints the secrets.
- A local mode on `localhost`, to try it on your own computer.
- A backup script and a restore procedure.
- Updates: `git pull && docker compose up -d --build`. The server applies its own migrations on start.
- A deploy guide for a hostcreators.sk VPS.
- CI builds the images and runs a smoke test against the running stack.

## Non-goals

- Kubernetes, several servers, or load balancing.
- A hosted platform (Fly, Render and the like).
- Published container images on a registry. Images are built on the server from the checkout.
- Email, push notifications, or monitoring stacks.
- S3 setup: the disk store is the default. S3 stays available through the existing `ORBIT_S3_*` variables, which are
  documented but not provisioned.

## Anti-goals

- A secret (master key, database password) in git, in an image, in a log line, or on the screen.
- Any service other than Caddy reachable from the internet. Postgres and the server get no published ports.
- A security header or the CSP made weaker than `apps/web/deploy/headers.md` requires.
- Data lost on `docker compose down`, on a rebuild or on an update.

## Constraints

- The server reads configuration from environment variables only (`apps/server/src/config.ts`). It needs
  `DATABASE_URL`, `ORBIT_MASTER_KEY` (32 bytes, base64url) and `ORBIT_BLOB_DIR`, and it listens on `PORT` (8080). It
  runs migrations at start (`main.ts`). It exposes `GET /v1/health`.
- Behind exactly one proxy (Caddy), `ORBIT_TRUST_PROXY=1`. Without it, rate limits would see every client as Caddy.
- The web app is static (`pnpm --filter @orbit/web build` → `apps/web/dist`). The API address is baked in at build time
  through `VITE_ORBIT_API`. It is built with `https://<domain>`, which `headers.md` recommends.
- Headers and caching must match `apps/web/deploy/headers.md` exactly:
  - The CSP with `frame-ancestors 'none'` and the same API origin.
  - `Referrer-Policy`, `X-Content-Type-Options` and `Permissions-Policy`.
  - The cache table.
  - The SPA fallback, except for `/v1/`.
- Browsers allow the app's encryption only on HTTPS or on `localhost`.
- The versions match CI: Node 22, Postgres 16, pnpm 10.28.0.
- The server runs from TypeScript through `tsx` (`start` script). The image keeps that: no new build step.
- The hosting must be a VPS with root access, where Docker can be installed. Shared web hosting cannot run this. The
  minimum is 1 vCPU, 1 GB RAM, ports 80 and 443 open, and an A (and AAAA, if IPv6) record for the domain.

## Approaches

1. **Compose with Caddy on one domain (chosen).** Caddy obtains certificates by itself and serves the static app with
   the headers, and the API sits on the same origin. That makes one domain, one certificate, and no CORS. Cost: Caddy's
   configuration has to reproduce `headers.md` by hand, so a test checks it.
2. **Compose with nginx and certbot.** It is more familiar, but certificate renewal is a second moving part, and there
   are more files to get right.
3. **A hosting platform.** Ruled out by the owner: they run their own server.

## Design

- **`deploy/docker-compose.yml`:**
  - `db` (postgres:16), with data on the `db-data` volume and a health check.
  - `server`, built from `deploy/server.Dockerfile`. Photos go on the `blobs` volume. It depends on a healthy `db`.
  - `web` (Caddy), built from `deploy/web.Dockerfile`. A first stage builds the app with
    `VITE_ORBIT_API=https://${ORBIT_DOMAIN}`, then it copies `dist` into a Caddy image. Its certificates go on the
    `caddy-data` volume. It publishes 80 and 443 (443/udp too, for HTTP/3).
  - Every service has `restart: unless-stopped`.
- **`deploy/Caddyfile`:**
  - `{$ORBIT_DOMAIN}`, with `/v1/*` (WebSocket included) proxied to `server:8080`.
  - Everything else is served from the static files, with the SPA fallback to `/index.html`.
  - Headers and cache rules come from `headers.md`.
  - The request body limit is left to the server.
- **`deploy/setup.sh <domain> [--local]`:**
  - It refuses to overwrite an existing `deploy/.env`.
  - It writes `ORBIT_DOMAIN`, `POSTGRES_PASSWORD` (random) and `ORBIT_MASTER_KEY` (32 random bytes, base64url) with
    mode 600. It never echoes them.
  - `--local` sets the domain to `localhost`. Caddy then uses its own local certificate, which the guide explains.
- **`deploy/backup.sh`:** writes `pg_dump` (custom format) plus a tar of the blobs volume to `deploy/backups/<timestamp>/`.
  The guide gives the restore steps.
- **`.gitignore`:** `deploy/.env` and `deploy/backups/`.
- **CI:** a `deploy` job runs the following steps.
  1. Runs `setup.sh --local`.
  2. Runs `docker compose up -d --build` and waits for health.
  3. Checks:
     - `/v1/health` through Caddy;
     - the CSP and the other headers on `/` and on a deep link;
     - the cache headers on `/sw.js` and on one `/assets/*` file;
     - that `/v1/nope` is not answered by the SPA;
     - a WebSocket upgrade on the WebSocket path.
  4. Tears the stack down.
- **`docs/deploy.md`:** the guide.
  - Requirements and a hostcreators.sk VPS checklist (order a VPS, install Docker, point the DNS, open the firewall).
  - Setup and local trial.
  - Updates, backup and restore, and changing limits through `.env`.
  - A warning: losing `ORBIT_MASTER_KEY` or the database means accounts cannot be recovered. Back up `.env` separately
    and safely.

## Left to the builder

- The exact Caddy directives, and the Dockerfile layering (installing pnpm with corepack, caching dependencies).
- The image tags pinned to minor versions.
- How the smoke test checks the WebSocket upgrade.
