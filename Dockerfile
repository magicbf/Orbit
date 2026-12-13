# Orbit in one container: the server answers the API (/v1/, WebSocket included) and serves the
# built web app on every other path. Used by the hosting's "Docker kontajner" app and by
# deploy/docker-compose.yml for local testing. See docs/deploy.md.
FROM node:22-bookworm-slim

ENV CI=true \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# Only for builds behind a TLS-inspecting proxy (CI sandboxes): the path of an extra CA bundle
# inside the build context. Empty everywhere else.
ARG NODE_EXTRA_CA_CERTS=""

WORKDIR /app
COPY . .

# The web app is built for the same origin as the API (empty VITE_ORBIT_API), so the image does not
# depend on the domain it runs under.
RUN corepack enable \
 && corepack prepare pnpm@10.28.0 --activate \
 && pnpm install --frozen-lockfile \
 && pnpm --filter @orbit/web build \
 && rm -f /app/deploy/.ca.crt \
 && mkdir -p /data/blobs \
 && chown -R node:node /data

ENV NODE_ENV=production \
    PORT=3000 \
    ORBIT_WEB_DIR=/app/apps/web/dist \
    ORBIT_BLOB_DIR=/data/blobs \
    ORBIT_TRUST_PROXY=1 \
    NODE_EXTRA_CA_CERTS=

WORKDIR /app/apps/server
EXPOSE 3000

# Runs as root only long enough to make the photo folder writable on a freshly mounted volume, then
# drops to the unprivileged `node` user for the server itself.
CMD ["sh", "-c", "mkdir -p \"$ORBIT_BLOB_DIR\" && chown -R node:node \"$ORBIT_BLOB_DIR\" 2>/dev/null; exec setpriv --reuid=node --regid=node --init-groups node_modules/.bin/tsx src/main.ts"]
