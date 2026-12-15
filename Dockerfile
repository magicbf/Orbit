# Orbit in one container: the server answers the API (/v1/, WebSocket included) and serves the
# built web app on every other path. Used by the hosting's "Docker kontajner" app and by
# deploy/docker-compose.yml for local testing. See docs/deploy.md.
FROM node:22-bookworm-slim

ENV CI=true \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# Only for builds behind a TLS-inspecting proxy (sandboxes): the path of an extra CA bundle (a public
# certificate, never a secret) inside the build context. Empty everywhere else.
ARG NODE_EXTRA_CA_CERTS=""

WORKDIR /app
COPY . .

# Files keep the permissions they had in the host's checkout, which may be private to its owner; the
# image is made readable by any user, since some hosts run containers as an arbitrary non-root user.
# The web app is built for the same origin as the API (empty VITE_ORBIT_API), so the image does not
# depend on the domain it runs under.
RUN corepack enable \
 && corepack prepare pnpm@10.28.0 --activate \
 && pnpm install --frozen-lockfile \
 && pnpm --filter @orbit/web build \
 && chmod -R a+rX /app \
 && chmod a+rx /app/deploy/start.sh \
 && mkdir -p /data/blobs \
 && chown -R node:node /data \
 && chmod -R a+rwX /data

ENV NODE_ENV=production \
    PORT=3000 \
    ORBIT_WEB_DIR=/app/apps/web/dist \
    ORBIT_BLOB_DIR=/data/blobs \
    ORBIT_TRUST_PROXY=1 \
    NODE_EXTRA_CA_CERTS=

WORKDIR /app/apps/server
EXPOSE 3000

# Runs as the unprivileged `node` user (numeric, so hosts that enforce non-root can verify it).
USER 1000:1000
CMD ["/app/deploy/start.sh"]
