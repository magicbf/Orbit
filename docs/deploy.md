# Putting Orbit online

Orbit runs as **one Docker container** with a **PostgreSQL database**. The container's server answers the API
(`/v1/…`, including the live WebSocket connection) and serves the web app on every other path, with the security
headers from `apps/web/deploy/headers.md`. The repository's `/Dockerfile` builds it.

This guide follows the hostcreators.sk WebAdmin (the beta "Spustiť Docker kontajner" option of a Git app). Any host that
runs a Dockerfile and gives you PostgreSQL works the same way.

## 1. Create the database

In WebAdmin, create a **PostgreSQL** database (version 17 or 18). Write down its **host**, **port** (usually 5432),
**database name**, **user** and **password**.

## 2. Create the master key

Orbit encrypts some server data with a master key. Create one over SSH (or on any computer with `openssl`):

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

**Keep a copy somewhere safe, off the server** (a password manager). If the key or the database is lost, accounts
cannot be recovered. Never commit it or paste it into a chat.

## 3. Set up the Git app

1. Connect the Git app to this repository and the branch you deploy (if WebAdmin shows a deploy key, add it in GitHub:
   repository → Settings → Deploy keys, read-only).
2. Turn on **Spustiť Docker kontajner** and choose **Docker kontajner**:

   | Field | Value |
   |---|---|
   | Pracovný adresár | `/` |
   | Dockerfile súbor | `/Dockerfile` |
   | Port v Docker kontajneri | `3000` |
   | Docker volume | click **+**, container path `/data` (photos are kept there) |

3. Under **Premenné prostredia** (environment variables), add:

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | `postgres://USER:PASSWORD@HOST:5432/DATABASE` from step 1 |
   | `ORBIT_MASTER_KEY` | the key from step 2 |

   If the password contains characters such as `@ : / ? # %`, write them URL-encoded (`@` → `%40`, `:` → `%3A`,
   `/` → `%2F`, `?` → `%3F`, `#` → `%23`, `%` → `%25`). If the database requires SSL, add `?sslmode=require` to the end of
   `DATABASE_URL`. That also checks the database's certificate. If the log then shows `self-signed certificate`, use
   `?sslmode=require&uselibpqcompat=true` instead, which encrypts without checking the certificate.

4. Click **Build a spustenie**. The first build takes a few minutes. **Zobraziť logy** should end with
   `listening on port 3000`.

## 4. Check it

- Open `https://<your-domain>/v1/health`: it must show `{"ok":true}`.
- Open `https://<your-domain>`: Orbit's sign-in page appears. Create an account, and on a second browser or phone
  another one, and send a message: it must arrive at once (that proves the live connection works through the host).
- From any computer with bash and curl, `deploy/smoke.sh https://<your-domain>` checks the headers, caching, routing
  and the WebSocket upgrade, one `ok` line each.

## Updating

Push the new code to the deployed branch, then click **Build a spustenie** again. Database changes are applied by the
server itself when it starts.

## Backups

The database and the `/data` volume are everything. Use the host's daily backups, and from time to time download a
database export from WebAdmin. Keep the master key from step 2 with the backups, but separately from them.

## Settings

Every server setting is an environment variable (the list is in the README, "Environment variables"); add it under
Premenné prostredia and rebuild. The image already sets `PORT=3000`, `ORBIT_WEB_DIR`, `ORBIT_BLOB_DIR=/data/blobs` and
`ORBIT_TRUST_PROXY=1` (one proxy, the host's, in front of the container). Photos can go to S3 instead of the volume with
`ORBIT_BLOB_STORE=s3` and the `ORBIT_S3_*` variables.

`ORBIT_TRUST_PROXY=1` assumes the container is reached only through the host's proxy, which adds the client's address.
If the container's external port is also reachable directly from the internet, a client could send a fake address and
dodge the per-address rate limits; in that case ask the host to close the port to the outside. The opposite case: if
sign-ups or logins start failing with "too many attempts" for everyone at once, the host has more than one proxy in
front. Set `ORBIT_TRUST_PROXY=2` under Premenné prostredia and rebuild.

## Troubleshooting

| The log says | Meaning |
|---|---|
| `DATABASE_URL is required` / `ORBIT_MASTER_KEY is required` | the variable is missing under Premenné prostredia |
| `ORBIT_MASTER_KEY must decode to 32 bytes` | the key was cut off when copied: create and paste it again |
| `ENOTFOUND` / `ECONNREFUSED` / `ETIMEDOUT` | the database host or port in `DATABASE_URL` is wrong, or the container may not reach it |
| `28P01` | wrong database user or password (check the URL-encoding) |
| `3D000` | the database name does not exist |
| `self-signed certificate` | see the SSL note in step 3 |
| `the photo folder /data/blobs is not writable` | the Docker volume is missing or read-only: add the `/data` volume in step 3 |
| `setpriv: ... Operation not permitted` | the host forbids switching users: ask their support, or report it here |

If the host's panel does not show the container's own output, open `orbit-errors.log` in the `/data` volume: each
start adds a `container started` line, followed by the reason if the server stopped.

If the app loads but messages only arrive after a reload, the host does not pass WebSocket connections through to the
container: ask their support to enable WebSockets for the Docker app.

## Trying it on your own computer

With Docker installed, from `deploy/`:

```bash
umask 077
echo "POSTGRES_PASSWORD=$(openssl rand -hex 32)" > .env.local
echo "ORBIT_MASTER_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" >> .env.local
docker compose --env-file .env.local up -d --build --wait
./smoke.sh http://127.0.0.1:3000
```

Then open `http://localhost:3000` (browsers allow Orbit's encryption on `localhost` without HTTPS). Stop it with
`docker compose --env-file .env.local down`; add `-v` to delete its data as well.
