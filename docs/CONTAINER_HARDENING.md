# Container runtime hardening — non-root services

**Issues:** [#1316 — Run production service containers as non-root users](https://github.com/Waffle-finance/waffle-finance-core/issues/1316)

## Summary

Every production service image runs its process under a dedicated, fixed-identity
non-root account with write access to exactly the directories the process needs —
nothing else. The images are designed so the root filesystem can be mounted
read-only at runtime.

| Image | Runtime identity | UID:GOD | Writable paths |
| --- | --- | --- | --- |
| `relayer/Dockerfile` | `waffle` | `10001:10001` | `.cursor`, `.idempotency-store`, `.settlement-failures`, `.tx-state-store`, `.refund-ledger`, `.stellar-proof-ledger`, `event-history` (all under `/app`), plus `/tmp` (tmpfs) |
| `resolver/Dockerfile` | `waffle` | `10001:10001` | `.soroban-cursor` (under `/app`), plus `/tmp` (tmpfs) |
| coordinator | **no image in repo** | — | The coordinator is only defined as a compose ops stack (`coordinator/ops/docker-compose.yml`: Prometheus + Grafana). It has no service `Dockerfile`/build definition to harden; if one is added it MUST follow the same pattern as the relayer/resolver images. |

Everything else in the images (application code, `node_modules`, `package.json`)
stays root-owned and is never written by the service process.

## Why each writable directory exists

Several relayer stores are module-level singletons created at import time, so
their directories must pre-exist in the image — otherwise `mkdirSync` runs
against the root-owned `/app` and the process dies with `EACCES` at boot:

| Directory | Service | Writer |
| --- | --- | --- |
| `/app/.cursor` | relayer | `CursorStore` — block-polling cursors |
| `/app/.idempotency-store` | relayer | `IdempotencyManager` — recovery idempotency records |
| `/app/.settlement-failures` | relayer | `SettlementFailureStore` (singleton) |
| `/app/.tx-state-store` | relayer | `TxStateStore` (singleton) |
| `/app/.refund-ledger` | relayer | `RefundLedger` (singleton) |
| `/app/.stellar-proof-ledger` | relayer | `StellarProofLedger` (singleton) |
| `/app/event-history` | relayer | `EventHistoryManager` — replay/archival history |
| `/app/.soroban-cursor` | resolver | `SorobanCursorStore` — Soroban ledger cursors |

Logs are **not** in this list: both services log structured JSON via pino to
stdout. Local log retention is owned by the container runtime's logging driver —
see [LOG_ROTATION.md](./LOG_ROTATION.md).

## Read-only root filesystem

Both images are compatible with `--read-only` provided `/tmp` is a tmpfs:

```sh
docker run --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --tmpfs /app/.cursor:rw,noexec,nosuid \
  ... wafflefinance/relayer:latest
```

(The state directories are baked into the image and writable by `waffle`, so
they do not need tmpfs unless you want per-run ephemeral state — for durable
state across restarts, mount named volumes at those paths instead.)

Kubernetes equivalent:

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  runAsGroup: 10001
  readOnlyRootFilesystem: true
  allowPrivilegeEscalation: false
  capabilities:
    drop: ["ALL"]
containers:
  - name: relayer
    volumeMounts:
      - name: tmp
        mountPath: /tmp
volumes:
  - name: tmp
    emptyDir:
      medium: Memory
      sizeLimit: 64Mi
```

## Platform-specific exceptions and base-image behaviour

1. **`node:22-alpine` / `node:20-alpine` (Alpine base).** The images ship a
   built-in `node` user (UID 1000). We deliberately create a *separate*
   `waffle` account (UID 10001) instead so the identity, UID, and ownership
   are explicit, stable across base-image upgrades, and identical between the
   relayer and resolver images. Alpine's `adduser -S` creates a system
   account with `/sbin/nologin` — the process is started via `ENTRYPOINT`,
   never via a login shell.
2. **`corepack enable` (resolver) runs as root at build time** and only writes
   shims into the image's Node installation. It is not needed at runtime and
   does not require a writable runtime filesystem.
3. **npm at runtime.** The relayer's `CMD` executes `node dist/index.js`
   directly — byte-for-byte the command `npm start` resolves to from
   `package.json` — so no npm cache or update-notifier file is ever written.
   `npm_config_cache=/tmp/.npm` is still exported as a safety net for
   interactive `docker run --entrypoint npm` debugging; under `--read-only`
   that requires the `/tmp` tmpfs mount above.
4. **Privileged ports.** No service binds below port 1024 (relayer `8080`,
   resolver metrics/health `3002`/`3003`), so no `CAP_NET_BIND_SERVICE` is
   required and all capabilities can be dropped.
5. **Docker Desktop (macOS/Windows).** Bind mounts from the host are
   re-mapped by the VM; the fixed `10001:10001` identity inside the image is
   unaffected. Named volumes inherit the directory ownership created in the
   `RUN mkdir/chown` layer. On native Linux hosts, pre-create host bind-mount
   directories with `chown 10001:10001` or the process will get `EACCES`.
6. **`docker run --user` overrides.** Passing `--user`/`runAsUser` other than
   `10001` may write files that the image's directories reject (group/other
   write bits are not set). Don't override the user; it is part of the
   contract.
7. **Windows containers** are not applicable — all services target Linux
   images.

## Smoke tests

`scripts/container-smoke-test.sh` builds each image and verifies:

- the runtime process identity is non-root (`id -u` ≠ 0),
- every declared state directory is writable under `--read-only --tmpfs /tmp`,
- startup produces no `EACCES`/`EROFS`/permission-denied errors,
- structured logs appear on stdout,
- `SIGTERM` triggers a clean shutdown.

The script is intentionally config-tolerant: services without full RPC
configuration exit through their config-validation path, and the script asserts
that the failure mode is *never* a permission error.

## Acceptance criteria mapping

- ✅ *Production service processes run as non-root* — `USER waffle` (10001) in
  both service images; verified by the smoke test's `id -u` check.
- ✅ *Runtime functionality succeeds with a read-only root filesystem wherever
  the service design permits* — writable surface is limited to the state
  directories listed above plus `/tmp`; smoke test runs each image with
  `--read-only`.
- ✅ *Platform-specific exceptions documented* — see the section above.
