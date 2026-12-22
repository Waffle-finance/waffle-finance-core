# ── Build stage ──────────────────────────────────────────────────────────────
FROM node:20-alpine AS builder
WORKDIR /app
RUN corepack enable
COPY package.json tsconfig.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
RUN npm run build

# ── Runtime stage ────────────────────────────────────────────────────────────
FROM node:20-alpine AS runtime

# Dedicated non-root runtime identity, fixed UID/GID (10001) so it matches the
# relayer image and stays stable across builds and volume mounts.
RUN addgroup -S -g 10001 waffle \
 && adduser  -S -u 10001 -G waffle -h /app -s /sbin/nologin waffle

WORKDIR /app
RUN corepack enable

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./

# Runtime state directories written by the resolver process. They are
# pre-created and owned by the runtime account because /app itself is
# root-owned: without this, SorobanCursorStore's mkdirSync at startup fails
# with EACCES the moment the image runs as non-root.
#
#   .soroban-cursor   Soroban ledger polling cursors (SorobanCursorStore)
#
# If RESOLVER_AMBIGUOUS_TX_LOG is set, its path must live in one of these
# directories or in a mounted volume — the root filesystem is not writable by
# the service account (see docs/CONTAINER_HARDENING.md).
RUN mkdir -p .soroban-cursor \
 && chown -R waffle:waffle .soroban-cursor

USER waffle

ENV NODE_ENV=production

# Structured logs (pino) go to stdout; retention is handled by the container
# runtime's logging driver (docs/LOG_ROTATION.md).
ENTRYPOINT ["node", "dist/index.js"]
CMD ["run"]
