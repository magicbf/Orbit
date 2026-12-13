# Orbit 10: Docker Compose and Deployment Implementation Plan

> **Superseded.** The owner deploys on their web hosting's single-container Docker app, not a VPS with Compose. See the
> Revision section of the spec. Only Task 1 ran, and its setup script was later removed. The work was built directly from
> the revised design. This plan is kept for the record.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Orbit on one server with three commands. Postgres, the server and Caddy run under Docker Compose, with
automatic HTTPS on the owner's domain.

**Architecture:**
- `deploy/` holds the whole setup: two Dockerfiles, `docker-compose.yml`, `Caddyfile`, and the setup, backup, restore
  and smoke scripts.
- Caddy serves the built web app and forwards `/v1/*` (WebSocket included) to the server on the same origin.
- The CSP header comes from the same `buildCsp` the app's `<meta>` tag uses, so the two cannot differ.
- CI brings the stack up in local mode and checks it end to end.

**Tech Stack:**
- Docker Compose v2: `node:22-bookworm-slim`, `postgres:16`, `caddy:2`.
- Shell scripts: bash and curl.
- GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-13-orbit-10-deploy-design.md`

## Global Constraints

- Versions: Node 22, Postgres 16, pnpm 10.28.0 (corepack), Caddy 2. Pin each image to a minor version tag, for example
  `postgres:16.x` or `caddy:2.10`, whichever is current.
- Postgres and the server publish no ports. Only `web` (Caddy) publishes `80:80`, `443:443` and `443:443/udp`.
- Every service has `restart: unless-stopped`. All data lives on named volumes: `db-data`, `blobs`, `caddy-data` and
  `caddy-config`.
- Server environment:
  - `DATABASE_URL=postgres://orbit:${POSTGRES_PASSWORD}@db:5432/orbit`
  - `ORBIT_MASTER_KEY` from `.env`
  - `ORBIT_BLOB_DIR=/data/blobs`
  - `ORBIT_TRUST_PROXY=1`
  - `PORT=8080`
- The server also loads `deploy/.env` through `env_file`, so that the owner can add `ORBIT_LIMIT_*` and other variables
  there.
- `deploy/.env` holds exactly `ORBIT_DOMAIN`, `POSTGRES_PASSWORD` and `ORBIT_MASTER_KEY`, in mode 600. Both
  `deploy/.env` and `deploy/backups/` are git-ignored and excluded from the Docker build context.
- A secret is never echoed by any script, baked into an image, or written to a log.
- The web app is built with `VITE_ORBIT_API=https://${ORBIT_DOMAIN}`.
- Headers and caching follow `apps/web/deploy/headers.md` exactly:
  - The CSP header is `buildCsp(api, { frameAncestors: true })` from `apps/web/scripts/csp.ts`.
  - `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and
    `Permissions-Policy: camera=(), microphone=(), geolocation=()`.
  - `Cache-Control`:
    - `no-cache` on everything by default (this covers `/sw.js`, `/index.html`, `/manifest.webmanifest`,
      `/theme-init.js` and the SPA fallback);
    - `public, max-age=31536000, immutable` on `/assets/*`;
    - `public, max-age=86400` on `/icons/*`.
  - The SPA fallback to `/index.html` covers every path that is not a file, except `/v1/*`, which always goes to the
    server.
- Server health URL: `GET /v1/health` returns `{"ok":true}`. WebSocket path: `/v1/messages/ws`.
- No new npm dependency. Scripts are bash with `set -euo pipefail` and must pass `shellcheck` where it is available.
- Docker in this container: start the daemon with `dockerd >/tmp/dockerd.log 2>&1 &` if `docker info` fails. If it
  cannot start, say so in the report and rely on the CI job (Task 4). Never claim a check passed that you did not run.

## Review Focus

1. **Update or rebuild:** `docker compose down` then `up -d --build` (no `-v`) keeps accounts and photos. Task 4's CI job
   checks that a sentinel row and file survive.
2. **Running setup twice:** a second `setup.sh` run refuses and leaves `.env` byte-identical, so keys are never
   replaced. Task 1 test.
3. **Deep links:** a link such as `/chats/alice` gets `index.html` with the full headers, but `/v1/nope` gets the
   server's 404 JSON, not the app. Task 3 smoke check.
4. **Header and meta CSP drift:** the header CSP must equal the `<meta>` CSP plus `; frame-ancestors 'none'`. Task 3
   smoke check.
5. **Postgres or the server reachable from the internet:** `docker compose config` must show no `ports` on `db` or
   `server`. Task 3 smoke check.

---

### Task 1: Setup script and ignores

**Files:**
- Create: `deploy/setup.sh` (executable), `deploy/test/setup.test.sh` (executable), `.dockerignore`
- Modify: `.gitignore`

**Interfaces:**
- Produces: `deploy/setup.sh <domain> | --local` writes `deploy/.env` next to the script, in this form:

  ```
  ORBIT_DOMAIN=...
  POSTGRES_PASSWORD=...
  ORBIT_MASTER_KEY=...
  ```

  - Exit 0 on success. On success it prints only the path it wrote and the next command, `docker compose up -d --build`.
  - Exit 1 if `.env` exists (message: `deploy/.env already exists; refusing to overwrite it`).
  - Exit 2 on a bad or missing argument (prints a usage line).

- [ ] **Step 1: Write the failing test** `deploy/test/setup.test.sh`. It copies `setup.sh` into a `mktemp -d` folder,
  runs it there, and asserts each of the following, printing `ok - <name>` or `not ok - <name>` and exiting non-zero on
  any failure:
  - `writes env`: `setup.sh orbit.example.com` exits 0, and `.env` has exactly the three keys, in that order, with
    `ORBIT_DOMAIN=orbit.example.com`.
  - `mode 600`: `stat -c %a .env` is `600`.
  - `master key`: the value is base64url with no padding, and decodes (after turning `-_` back into `+/` and padding) to
    exactly 32 bytes.
  - `password`: the value matches `^[0-9a-f]{64}$`.
  - `fresh secrets`: two runs in two separate folders give different keys and different passwords.
  - `no echo`: the captured stdout and stderr contain neither the key nor the password.
  - `refuses overwrite`: a second run exits 1, and `.env` is byte-identical (compare with `cmp`).
  - `local`: `setup.sh --local` gives `ORBIT_DOMAIN=localhost`.
  - `bad domain`: `setup.sh 'bad domain'`, `setup.sh 'https://x.com'`, `setup.sh ''` and no argument at all each exit 2,
    and no `.env` is created.
- [ ] **Step 2: Run** `bash deploy/test/setup.test.sh`. Expected: it fails (no `setup.sh`).
- [ ] **Step 3: Implement `deploy/setup.sh`.**
  - A domain must match `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$` after lowercasing,
    or be the literal `localhost` given through `--local`.
  - Master key: `head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'`.
  - Password: `head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'`.
  - Write under `umask 077` to a temp file in the same folder, then `mv` it into place.
- [ ] **Step 4: Add the ignores.**
  - `.gitignore` gets `deploy/.env` and `deploy/backups/`.
  - `.dockerignore` (repo root) gets `**/node_modules`, `.git`, `apps/web/dist`, `apps/web/test-dist`,
    `apps/web/test-results`, `.superpowers`, `deploy/.env` and `deploy/backups`.
- [ ] **Step 5: Run** `bash deploy/test/setup.test.sh`, and `shellcheck deploy/*.sh deploy/test/*.sh` if it is
  installed. Expected: every line is `ok`.
- [ ] **Step 6: Commit:** `feat(deploy): setup script writes secrets file once`.

### Task 2: Server image and the database

**Files:**
- Create: `deploy/server.Dockerfile`, `deploy/docker-compose.yml` (services `db` and `server`; Task 3 adds `web`)

**Interfaces:**
- Consumes: `deploy/.env` from Task 1.
- Produces: Compose project `name: orbit`, with build context `..` (the repo root) and services `db` and `server` as in
  Global Constraints.
  - `server` has a healthcheck:
    `node -e "fetch('http://127.0.0.1:8080/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`.
  - `db` has a healthcheck: `pg_isready -U orbit -d orbit`.
  - `server` uses `depends_on: db: condition: service_healthy`.

- [ ] **Step 1: Write `deploy/server.Dockerfile`.** It is multi-stage:
  1. **deps:** `corepack enable`, `corepack prepare pnpm@10.28.0 --activate`. Copy `package.json`, `pnpm-lock.yaml`,
     `pnpm-workspace.yaml` and every `package.json` of `packages/*` and `apps/server`. Run
     `pnpm install --frozen-lockfile --filter @orbit/server...`.
  2. **run:** copy the deps stage plus `packages/` and `apps/server/` sources. Drop test files only if that is simple.
     Create `/data/blobs` owned by `node`, `USER node`, `WORKDIR /app/apps/server`, `EXPOSE 8080`, and run
     `CMD ["node_modules/.bin/tsx", "src/main.ts"]`.

  No `.env` is copied, and no `ARG` or `ENV` carries a secret.
- [ ] **Step 2: Write `deploy/docker-compose.yml`** with `db` and `server`, following the Interfaces and Global
  Constraints.
  - `db` gets `POSTGRES_USER=orbit`, `POSTGRES_DB=orbit` and `POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?run setup.sh}`.
  - Variables come from `deploy/.env`, which Compose reads automatically when run from `deploy/`.
- [ ] **Step 3: Verify.**
  - From `deploy/`, after `./setup.sh --local`, run `docker compose up -d --build db server`.
  - Then `docker compose ps` shows both services `healthy` within 60 s.
  - `docker compose exec server node -e "fetch('http://127.0.0.1:8080/v1/health').then(r=>r.text()).then(console.log)"`
    prints `{"ok":true}`.
  - `docker compose logs server` contains `listening on port 8080` and no secret value. Grep it for the master key and
    the password, and expect no match.
  - Then run `docker compose down -v` and delete the test `.env`.
- [ ] **Step 4: Commit:** `feat(deploy): server image and compose with postgres`.

### Task 3: Web image, Caddy and the smoke check

**Files:**
- Create: `deploy/web.Dockerfile`, `deploy/Caddyfile`, `deploy/caddy-headers.ts`, `deploy/smoke.sh` (executable)
- Modify: `deploy/docker-compose.yml` (adds `web`)

**Interfaces:**
- Consumes: Task 2's compose file and `buildCsp` from `apps/web/scripts/csp.ts`.
- Produces:
  - Service `web`:
    - built with `args: { ORBIT_DOMAIN: ${ORBIT_DOMAIN} }`;
    - `environment: ORBIT_DOMAIN`;
    - publishes the three ports;
    - volumes `caddy-data:/data` and `caddy-config:/config`;
    - `depends_on: server: condition: service_healthy`.
  - `deploy/smoke.sh <base-url> [--insecure]` exits 0 when every check passes. It prints `ok - <name>` or
    `not ok - <name>` per check. `--insecure` adds `-k` to curl, for the local certificate.

- [ ] **Step 1: Write `deploy/smoke.sh`.** These are the checks. It runs `docker compose config` from the script's own
  folder.
  - `health`: `GET <base>/v1/health` returns 200 with body `{"ok":true}`.
  - `index headers`: `GET <base>/` returns 200, and each of the CSP, `Referrer-Policy`, `X-Content-Type-Options` and
    `Permissions-Policy` headers has the exact Global Constraints value.
  - `csp matches meta`: the CSP header equals the `content` of the `<meta http-equiv="Content-Security-Policy">` in the
    body plus `; frame-ancestors 'none'`.
  - `csp names api`: the CSP contains `connect-src 'self' <base> wss://<host>`.
  - `deep link`: `GET <base>/chats/alice` returns 200 with the same body as `/`, and `Cache-Control: no-cache`.
  - `api not spa`: `GET <base>/v1/nope` returns 404 with a JSON content-type.
  - `cache sw`: `/sw.js` has `Cache-Control: no-cache`.
  - `cache asset`: the first `/assets/*.js` named in `index.html` has `public, max-age=31536000, immutable`.
  - `cache icon`: one file under `/icons/` (any named in `manifest.webmanifest`) has `public, max-age=86400`.
  - `websocket`: `curl --http1.1 -s -o /dev/null -w '%{http_code}' --max-time 3` against `/v1/messages/ws`, with
    `Connection: Upgrade`, `Upgrade: websocket`, `Sec-WebSocket-Version: 13` and a fixed `Sec-WebSocket-Key`, prints
    `101`. Ignore curl's exit 28.
  - `no internal ports`: `docker compose config --format json` shows no `ports` on `db` or `server`.
  - `trust proxy`: the same config has `ORBIT_TRUST_PROXY: "1"` on `server`.
- [ ] **Step 2: Run** `./smoke.sh https://localhost --insecure` against Task 2's stack (no `web` yet). Expected: it
  fails at `health` (connection refused).
- [ ] **Step 3: Write `deploy/caddy-headers.ts`.** Run with `node` (Node 22's type stripping), it imports `buildCsp`
  and prints, for the domain in `argv[2]`, a Caddyfile snippet:

  ```
  header Content-Security-Policy "<csp>"
  ```

  The CSP is `buildCsp('https://' + domain, { frameAncestors: true })`.
- [ ] **Step 4: Write `deploy/web.Dockerfile`.** It is multi-stage:
  1. **build:** the same pnpm setup as the server image, then `pnpm install --frozen-lockfile --filter @orbit/web...`.
     Copy the sources, then run `VITE_ORBIT_API=https://${ORBIT_DOMAIN} pnpm --filter @orbit/web build` and
     `node deploy/caddy-headers.ts ${ORBIT_DOMAIN} > /csp.caddy`.
  2. **run:** `FROM caddy:2.x-alpine`. Copy `apps/web/dist` to `/srv`, `/csp.caddy` to `/etc/caddy/csp.caddy`, and
     `deploy/Caddyfile` to `/etc/caddy/Caddyfile`.

  If `ORBIT_DOMAIN` is empty, the build fails.
- [ ] **Step 5: Write `deploy/Caddyfile`.** In the site block `{$ORBIT_DOMAIN}`:
  - `encode zstd gzip`;
  - `handle /v1/* { reverse_proxy server:8080 }`;
  - `handle { root * /srv; try_files {path} /index.html; file_server }`;
  - the headers on every static response: `import /etc/caddy/csp.caddy` plus the three fixed headers;
  - `Cache-Control "no-cache"` by default, overridden for the `/assets/*` and `/icons/*` matchers.

  Make sure the static `Cache-Control` and CSP headers do not land on `/v1/*` responses where they would override the
  server's own `cache-control: no-store` on blob downloads. Scope them to the static `handle`.
- [ ] **Step 6: Add `web` to the compose file** as in Interfaces.
- [ ] **Step 7: Verify.** Run `docker compose up -d --build`, then `./smoke.sh https://localhost --insecure`. Expected:
  every line is `ok`. Also check that `curl -k -sI https://localhost/v1/blobs/x` shows the server's own headers and no
  `immutable`.
- [ ] **Step 8: Commit:** `feat(deploy): caddy web image with headers and smoke check`.

### Task 4: Backup, restore, CI and the guide

**Files:**
- Create: `deploy/backup.sh`, `deploy/restore.sh` (both executable), `docs/deploy.md`
- Modify: `.github/workflows/ci.yml` (adds a `deploy` job), `README.md` (a "Run your own server" link to
  `docs/deploy.md`), `docs/superpowers/roadmap.md` (09 merged as magicbf/Orbit#6; 10 implemented)

**Interfaces:**
- Consumes: the compose stack and `smoke.sh` from Task 3.
- Produces:
  - `deploy/backup.sh` writes `deploy/backups/<UTC yyyymmdd-HHMMSS>/` (mode 700), containing:
    - `db.dump`, from `docker compose exec -T db pg_dump -U orbit -Fc orbit`;
    - `blobs.tar`, from `docker compose exec -T server tar -C /data/blobs -cf - .`.

    It prints the folder path.
  - `deploy/restore.sh <backup-dir>` runs the following steps.
    1. Refuses if the folder lacks either file (exit 2).
    2. Stops `server`.
    3. Restores with `pg_restore --clean --if-exists -U orbit -d orbit` through `exec -T db`.
    4. Replaces the blobs with `docker compose run --rm --no-deps --entrypoint sh server -c 'find /data/blobs -mindepth 1 -delete && tar -C /data/blobs -xf -'`.
    5. Starts `server` and waits for it to be healthy.

- [ ] **Step 1: Add the CI `deploy` job.** It runs on `ubuntu-latest`, needs no Postgres service, and has
  `working-directory: deploy`. It fails at Step 3 until the scripts exist. Its steps:
  1. `./setup.sh --local`
  2. `docker compose up -d --build --wait`
  3. `./smoke.sh https://localhost --insecure`
  4. Sentinel: insert a row
     `docker compose exec -T db psql -U orbit -d orbit -c "CREATE TABLE smoke_sentinel(v text); INSERT INTO smoke_sentinel VALUES ('kept')"`
     and write a file `docker compose exec -T server sh -c 'echo kept > /data/blobs/smoke-sentinel'`.
  5. Persistence: `docker compose down && docker compose up -d --wait`. Both sentinels are still there.
  6. Backup round trip:
     1. `./backup.sh`
     2. Drop the sentinel table and delete the sentinel file.
     3. `./restore.sh <printed dir>`
     4. Both sentinels are back.
     5. `./smoke.sh` again.
  7. `docker compose logs` contains neither secret from `.env`, checked with `grep -F -f` over the two values.
  8. `if: always()`: `docker compose down -v`.
- [ ] **Step 2: Run the same sequence locally** if Docker works here. Expected: it fails at `./backup.sh` (missing).
- [ ] **Step 3: Implement `deploy/backup.sh` and `deploy/restore.sh`** per Interfaces, with `set -euo pipefail` and
  `cd "$(dirname "$0")"`. Each `exec`/`run` command passes `-T`.
- [ ] **Step 4: Run the sequence again.** Expected: every check passes, the sentinels survive each phase, and the logs
  are clean.
- [ ] **Step 5: Write `docs/deploy.md`.** Sections, in order:
  1. **What you need:** a VPS with root access (shared web hosting cannot run Docker), at least 1 vCPU and 1 GB RAM,
     Ubuntu 24.04 or Debian 12, a domain, and ports 80 and 443 open.
  2. **On hostcreators.sk:** order a VPS (not web hosting). In the DNS zone, add an A record (and AAAA, if the VPS has
     IPv6) for the domain pointing at the VPS. Wait for DNS, then check with `dig +short <domain>`. Open 80 and 443 in
     the VPS firewall.
  3. **Install Docker:** the official convenience script, or the apt repository steps from docs.docker.com. Add your
     user to the `docker` group.
  4. **Install Orbit:** `git clone`, `cd Orbit/deploy`, `./setup.sh <domain>`, `docker compose up -d --build`. Open
     `https://<domain>`.
  5. **Back up `.env`:** copy it somewhere safe, off the server. Warning: losing `ORBIT_MASTER_KEY` or the database
     cannot be undone, and accounts cannot be recovered.
  6. **Try it on your own computer:** `./setup.sh --local`, then `https://localhost`. Accept Caddy's local certificate,
     or run `docker compose exec web caddy trust`.
  7. **Update:** `git pull && docker compose up -d --build`. Migrations run on their own.
  8. **Backups:** `./backup.sh`, with a daily cron line example that copies the folder off the server.
     **Restore:** `./restore.sh deploy/backups/<dir>`.
  9. **Settings:** add `ORBIT_LIMIT_*` and other variables to `deploy/.env`, then run `docker compose up -d`. Link to the
     server's configuration list. To use S3 for photos, set `ORBIT_BLOB_STORE=s3` and the `ORBIT_S3_*` variables.
  10. **Logs and status:** `docker compose ps`, `docker compose logs -f server`.
  11. **Troubleshooting:** the certificate is not issued (DNS not pointing at the VPS yet, or port 80 closed); "the app
      says it can't reach the server"; resetting a stuck build.
- [ ] **Step 6: Update the README link and the roadmap.**
- [ ] **Step 7: Commit:** `feat(deploy): backups, CI deploy check and deploy guide`.
