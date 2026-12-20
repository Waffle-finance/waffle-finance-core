# ── Build stage ──────────────────────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json tsconfig.json ./
RUN npm install

COPY src ./src
RUN npm run build

# ── Runtime stage ────────────────────────────────────────────────────────────
FROM node:22-alpine AS runtime

# Dedicated non-root runtime identity. Fixed UID/GID (10001) so ownership is
# reproducible across builds and predictable for host volume mounts. The
# account is a system account with no login shell and no password.
RUN addgroup -S -g 10001 waffle \
 && adduser  -S -u 10001 -G waffle -h /app -s /sbin/nologin waffle

WORKDIR /app

# npm_config_cache keeps any npm invocation (e.g. `docker run --entrypoint npm`)
# out of the root-owned workdir; it points at /tmp, which is the only generic
# writable path under `--read-only` (mount it as tmpfs, see docs/CONTAINER_HARDENING.md).
ENV NODE_ENV=production \
    npm_config_cache=/tmp/.npm

COPY package.json ./
RUN npm install --omit=dev

COPY --from=builder /app/dist ./dist

# Only the runtime state directories the relayer actually writes are writable
# by the service account. Everything else in the image stays root-owned and
# read-only for the process, which is what makes `--read-only` viable:
#
#   .cursor                 block-polling cursors           (CursorStore)
#   .idempotency-store      recovery idempotency records    (IdempotencyManager)
#   .settlement-failures    settlement failure log          (module-level singleton)
#   .tx-state-store         relay tx lifecycle records      (module-level singleton)
#   .refund-ledger          XLM refund idempotency ledger   (module-level singleton)
#   .stellar-proof-ledger   consumed-proof replay guard     (module-level singleton)
#   event-history           replay / archival event history
#
# These are pre-created here because several of the stores are constructed at
# module import time and would otherwise attempt mkdir in the root-owned /app.
RUN mkdir -p .cursor .idempotency-store .settlement-failures \
             .tx-state-store .refund-ledger .stellar-proof-ledger \
             event-history \
 && chown -R waffle:waffle .cursor .idempotency-store .settlement-failures \
                           .tx-state-store .refund-ledger .stellar-proof-ledger \
                           event-history

USER waffle

EXPOSE 8080

# Structured logs (pino) go to stdout — no log files are written inside the
# container, so log retention is owned by the container runtime's logging
# driver (rotation defaults: docs/LOG_ROTATION.md).
#
# node dist/index.js is the exact command `npm start` resolves to via
# package.json ("start": "node dist/index.js"); exec-form node avoids npm's
# cache/update-notifier writes entirely, which keeps the process running
# under a read-only root filesystem.
CMD ["node", "dist/index.js"]
