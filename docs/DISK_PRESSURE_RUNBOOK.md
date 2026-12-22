# Disk Pressure Runbook

> **Last updated:** 2026-09-26
> **Maintainer:** Operations team
> **Related docs:** [docs/OPERATIONS.md](OPERATIONS.md), [docs/ALERTING.md](ALERTING.md), [docs/DEPLOYMENT_ROLLBACK_RUNBOOK.md](DEPLOYMENT_ROLLBACK_RUNBOOK.md), [docs/SAFE_RECOVERY_GUIDE.md](SAFE_RECOVERY_GUIDE.md), [docs/DRIFT_DETECTION_RUNBOOK.md](DRIFT_DETECTION_RUNBOOK.md), [coordinator/docs/database-durability.md](../coordinator/docs/database-durability.md)

Low disk does not affect every WaffleFinance service the same way. The
coordinator loses SQLite writes (including its write-ahead log) before anything
else visibly fails. The relayer keeps seven on-disk stores whose whole purpose
is to prevent double-submits and lost recovery work; a full filesystem turns
their atomic writes into silent `warn`-level persist failures. The resolver
loses only its Soroban cursor, but that forces event replay from the ledger
head. Deployment containers fail earlier than all of them: builds and image
layers stop being writable long before the services notice.

This runbook defines the persistent paths per service, the signals that show
exhaustion is approaching, and a remediation order that never deletes live
order state or secret material to buy headroom.

---

## Table of Contents

- [Severity ladder and response budget](#severity-ladder-and-response-budget)
- [Persistent-path inventory](#persistent-path-inventory)
  - [Coordinator](#coordinator)
  - [Relayer](#relayer)
  - [Resolver](#resolver)
  - [Deployment and ops containers](#deployment-and-ops-containers)
- [Disk-pressure signals](#disk-pressure-signals)
- [Response order](#response-order)
- [Safe cleanup boundaries](#safe-cleanup-boundaries)
- [Prohibited shortcuts](#prohibited-shortcuts)
- [Non-destructive remediation procedures](#non-destructive-remediation-procedures)
- [Capacity expansion](#capacity-expansion)
- [Verification and acceptance checklist](#verification-and-acceptance-checklist)
- [Drill: constrained-storage rehearsal](#drill-constrained-storage-rehearsal)
- [Escalation](#escalation)

---

## Severity ladder and response budget

| Free space on the affected mount | Severity | Response budget | Meaning |
|---|---|---|---|
| `< 20%` (warning alert fires) | warning | act within 30 minutes | Headroom is shrinking; run the audit script and plan remediation |
| `< 10%` (critical alert fires) | critical | act within 5 minutes | SQLite WAL growth or a relayer store write can fail at any moment |
| `< 5%`, or any `ENOSPC` / `SQLITE_FULL` / `database or disk is full` log | emergency | immediate | Treat as an incident: stop write amplification first, remediate second |

The alert rules referenced here live in the `host_disk_pressure` group of
[coordinator/ops/coordinator-alerts.yml](../coordinator/ops/coordinator-alerts.yml)
and evaluate `node_filesystem_*` metrics scraped from node_exporter. Apply the
same rule group to relayer and resolver hosts by pointing their Prometheus
`rule_files` entry at the same file; the expressions are host-scoped, not
coordinator-scoped.

---

## Persistent-path inventory

All relayer and resolver stores are resolved relative to the process working
directory (`process.cwd()`). In containerized deployments the working directory
is `/app`, so these paths only survive restarts if a volume is mounted at them.
Every store writes atomically (`*.tmp` + rename); a `*.tmp` file that survives a
restart is a crash leftover, never live state.

### Coordinator

| Path | Contents | Loss tolerance |
|---|---|---|
| `$DATABASE_URL` when it is a `file:` URL (default `./wafflefinance.db`), resolved from the coordinator working directory | Order cache rows, `order_events`, `audit_log`, `processed_events`, encrypted preimage ciphertext, chain cursors, Soroban checkpoints | Rebuildable cache (ADR-003: coordinator DB is a cache, re-derivable from chain events), but never delete it during an incident — rebuild is a deliberate, slow procedure, not a disk-pressure fix |
| `wafflefinance.db-wal`, `wafflefinance.db-shm` (siblings of the DB file) | SQLite write-ahead log and shared-memory index | WAL grows under write load; it is reclaimed only through checkpointing, never by deleting the files |
| `coordinator/migrations/*.sql`, `coordinator/src/persistence/schema.sql` | Migration inputs read at startup | Repository files; must remain readable or startup fails with `FatalStartupError` |
| Operator-chosen export destinations (NDJSON audit export, order lifecycle export) | Compliance/incident exports produced by `audit-exporter.ts` and `order-export.ts` | Consumes disk by design; archive off-host on a schedule instead of writing unbounded local copies |
| `.env` / secret manager entry holding `SECRET_STORAGE_KEY` | Preimage encryption key | Never move, copy, or delete as a space-saving action |
| Postgres data volume, when `DATABASE_URL` is `postgres://` | Same logical data as the SQLite file | Capacity work belongs to the database host, using `pg_*` tooling; the coordinator-side steps below still apply to its local stores |

Coordinator disk-pressure specifics:

- SQLite runs in WAL mode by requirement. Startup fails fast when WAL cannot
  be activated (network filesystems, some volume mounts) with a
  `FatalStartupError` naming `journal_mode`. Treat that error during a
  disk-pressure incident as a symptom of the volume, not a config bug (#747).
- The retention runner (`coordinator/src/retention/retention-policy.ts`) is the
  only sanctioned path that clears expired `processed_events` rows and expired
  preimage ciphertext on archived terminal orders. It never touches
  `audit_log` (legal hold) or active settlement rows. Trigger it through the
  coordinator's maintenance path; do not hand-write SQL equivalents.
- The archival policy (`archival-policy.ts`) soft-deletes stale `announced`
  orders by stamping `archived_at`; rows stay in the database for on-chain
  reactivation. Archival is not a disk-recovery lever.

### Relayer

Default store directories, all under the relayer working directory:

| Directory | Writer | Why it exists | Loss tolerance |
|---|---|---|---|
| `.idempotency-store/` | `IdempotencyManager` (`src/idempotency.ts`) | One JSON record per `orderId + actionType`; the guard that prevents double claim/refund/escrow-submit on retry | **Safety-critical.** Deleting it removes double-submit protection for in-flight orders |
| `.tx-state-store/` | `TxStateStore` (`src/services/tx-state-store.ts`) | Per-order transaction lifecycle (`pending_submission → … → complete`), used by startup `reconcile()` to recover in-flight transactions | **Safety-critical.** Deleting it orphans broadcast transactions |
| `.settlement-failures/` | `SettlementFailureStore` (`src/services/settlement-failure-store.ts`) | Append-only per-order failure history; drives `/api/admin/settlement-failures`; `partial_settlement` records are marked `requires_review` | Operator evidence; archive, do not delete |
| `.refund-ledger/` | `RefundLedger` (`src/services/refund-ledger.ts`) | Refund idempotency ledger, one JSON file per order | **Safety-critical** while any refund window is open |
| `.stellar-proof-ledger/` | `StellarProofLedger` (`src/services/stellar-proof-ledger.ts`) | Proof records rebuilt into memory at startup | Rebuildable from chain data; still archive before removing |
| `.cursor/` | `CursorStore` (`src/utils/cursor-store.ts`) | Numeric block cursors, one JSON file per poller label | Cursor-safety state; losing it forces replay from the chain head (correct but slow) |
| `event-history/` (plus `event-history/archives/`) | `EventHistoryManager` (`src/utils/event-history.ts`) | Bounded memory window plus dated archive batches; configured with `maxDiskEvents` (default 10,000) and `archiveAfterDays` (default 30) | Archive batches are the relayer's own archival output and the primary safe reclamation target |
| Recovery job store (when configured with a `storageDir`) | `RecoveryJobStore` (`src/services/recovery/RecoveryJobStore.ts`) | Durable recovery/refund jobs with redacted order snapshots, resumed after restart (#1083) | **Safety-critical.** Files are records of unfinished recovery work |

Relayer disk-pressure specifics:

- Every store writes with `writeFileSync(tmp)` + `renameSync`. On a full
  filesystem the write throws; `TxStateStore`, `SettlementFailureStore`,
  `RefundLedger`, `StellarProofLedger`, and `RecoveryJobStore` log the failure
  at `warn` and keep running with the in-memory copy only. That is the
  signature of disk pressure in relayer logs: repeated `persist failed` /
  `[recovery-job-store] persist failed` warnings.
- `IdempotencyManager` persistence failures surface through its own
  `IdempotencyError` paths; any idempotency error during an incident is a
  stop-and-investigate signal, because the double-submit guard may be degraded.
- Stores are per-process-working-directory. Two relayer instances sharing a
  working directory without distinct `storageDir` options will interleave
  records; keep one volume per instance.

### Resolver

| Path | Contents | Loss tolerance |
|---|---|---|
| `.soroban-cursor/` (resolver working directory) | `SorobanCursorStore` records, one JSON file per polling label | Losing it restarts Soroban polling from the current ledger head — replay-safe but slow; prefer archiving over deleting |
| Signing key ring (`src/key-rotation.ts`) | Built from env/secret store input; raw key material is never persisted to disk | Never handled as files; capacity work must not touch the secret source |
| Container writable layer (`/app` under `USER node`) | Nothing else persistent by design (`resolver/Dockerfile` declares no volumes) | Mount `.soroban-cursor` on a volume or every restart pays replay cost |

### Deployment and ops containers

| Path / layer | Contents | Loss tolerance |
|---|---|---|
| Prometheus TSDB (`coordinator/ops/docker-compose.yml` `prometheus` service data) | Scraped metric history; compose caps retention at 7 days and a retention size cap | Safe to shorten retention or cap size; history loss degrades trend analysis only |
| Grafana volume `grafana_data` | Dashboards and provisioning state | Back up before removing the volume |
| node_exporter container | Read-only host metrics mount | No writable state |
| Relayer/resolver image layers (`node:2x-alpine` builder + runtime) | `npm install` outputs and `dist/` | Rebuildable; prune dangling layers/build cache safely |
| Docker container json-file logs | Service stdout/stderr | Rotatable and truncatable; rotation config change requires a daemon reload and container restart |
| Contract build outputs: `artifacts/`, `cache/`, `forge-cache/`, `typechain-types/`, `soroban/target/`, `*.wasm` | Compilers' derived output | Fully rebuildable |
| `deployments.<network>.json` (repo root, e.g. `deployments.testnet.json`) | Authoritative deployed contract addresses | **Never delete or move.** It is state, not build output; it is also version-controlled, so "cleanup" of it means git history loss |
| `.env`, secret manager entries | Keys (`SECRET_STORAGE_KEY`, relayer/resolver signing keys) | Never touched by disk remediation |

---

## Disk-pressure signals

Metric-based (node_exporter, scraped as job `wafflefinance-host`):

- `node_filesystem_avail_bytes / node_filesystem_size_bytes` dropping below the
  thresholds in the severity ladder.
- `predict_linear(node_filesystem_avail_bytes[1h], 4 * 3600) < 0` — the mount
  will be exhausted within roughly four hours at the current burn rate.
- `node_filesystem_files_free` below ~10,000 — inode exhaustion, which fails
  writes even with free bytes remaining.

Symptom-based, per service:

| Symptom | Where to look | Meaning |
|---|---|---|
| `FatalStartupError` mentioning `journal_mode` other than `wal` | Coordinator startup logs | DB volume cannot support WAL; common under strange mounts and full/oddly-capped volumes |
| SQLite `SQLITE_FULL` / `database or disk is full` | Coordinator logs, error codes in the 1xxx database band | Main DB file or WAL could not grow |
| Repeated `[recovery-job-store] persist failed`, `persist failed`, or equivalent store-write warnings | Relayer logs | A durable store is running memory-only; restart will lose that state |
| `IdempotencyError` | Relayer logs | Double-submit guard degraded; stop the relayer's intake before it worsens |
| Listener progress stalls (`resolver_listener_progress_state{state="degraded"}`) with ENOSPC in logs | Resolver `/telemetry`, `/listener-health` | Cursor writes failing; replay cost on restart |
| `no space left on device` during `docker build`, layer write, or image pull | Build/CI logs | Image-layer or build-cache exhaustion |
| Prometheus `TSDB compaction failed` or head-block errors | Prometheus logs | TSDB mount full; retention flags are the lever |
| Health/readiness endpoints return errors or 503 | Coordinator `:3001/health`, `:8080` relayer health routes, resolver telemetry | Late-stage symptom; consult [docs/HEALTH_DASHBOARD.md](HEALTH_DASHBOARD.md) for the authoritative endpoint list |

The repository also ships a read-first audit helper:

```bash
bash scripts/disk-pressure-audit.sh            # report only, changes nothing
bash scripts/disk-pressure-audit.sh --json    # machine-readable report
```

It prints per-path usage for every directory listed above, flags crash-leftover
`*.tmp` files, reports archive batches past their retention window, and exits
non-zero when free space is below the warning threshold. Its `--apply-safe`
mode performs only the two whitelisted actions described in
[Non-destructive remediation procedures](#non-destructive-remediation-procedures).

---

## Response order

Follow this order. Each step is chosen so the next one has more room and none
of them destroys live state.

1. **Confirm scope.** Run the audit script and `df -h` on the affected mount.
   Identify whether the pressure is on a service data volume, the container
   writable layer, Docker's storage pool, or a build host.
2. **Stop write amplification that is optional.**
   - Pause scheduled audit/lifecycle exports to local disk; point them at the
     archive host or defer them.
   - Defer contract builds, bindings regeneration, and image builds on the
     affected host.
   - Do **not** stop the coordinator, relayer, or resolver processes as a
     space-saving action: stopping them does not reclaim meaningful space and
     it freezes order processing.
3. **Reclaim bounded, derived space.** Apply the safe reclamation procedures
   below, in the order listed there.
4. **Archive, then expand.** If free space is still under the critical
   threshold, move archive-class data off-host, then execute the capacity
   expansion procedure.
5. **Verify.** Re-run the audit script, confirm store-write warnings have
   stopped in service logs, and confirm health endpoints recover.

---

## Safe cleanup boundaries

| Path / class | Allowed under disk pressure | Never allowed |
|---|---|---|
| Docker dangling images, stopped containers, build cache | `docker image prune` / `docker builder prune` for dangling entries only | `docker system prune -a` on a host serving live containers without an inventory check |
| Container json-file logs | Rotate/truncate via the daemon `max-size`/`max-file` settings, then restart the container in a maintenance window | Deleting `/var/lib/docker/containers/**/` log files while the container runs |
| Prometheus TSDB | Lower `--storage.tsdb.retention.size`/`.time`; let compaction reclaim | Deleting block directories under the TSDB path manually |
| `event-history/archives/*.json` | Move or tar batches older than the retention window to the archive host | Deleting in place without an off-host copy |
| Crash-leftover `*.tmp` inside relayer/resolver store directories | Remove only files matching `*.tmp` older than one day (what `--apply-safe` does) | Removing any `*.json` record in a store directory |
| Relayer durable stores (`.idempotency-store`, `.tx-state-store`, `.settlement-failures`, `.refund-ledger`, recovery job store) | Archive a copy off-host when sizes are anomalous, with the service running | Deleting, truncating, or rewriting records as a space-saving action |
| Cursor stores (`.cursor`, `.soroban-cursor`) | Archive after stopping the owning service, then restart (replay cost only) | Deleting cursors while the poller runs |
| Coordinator SQLite files (`wafflefinance.db`, `-wal`, `-shm`) | Grow the volume; checkpoint WAL via the maintenance window procedure | `rm` of the DB or its `-wal`/`-shm` siblings at any time, running or stopped |
| DB rows (`orders`, `order_events`, `audit_log`) | Only the service's own retention/archival runners, on their configured schedules | Any manual `DELETE`/`TRUNCATE`, including for archived orders |
| Secrets (`.env`, `SECRET_STORAGE_KEY`, signing keys) | Nothing; capacity work belongs to the secret backend | Copying, moving, printing, or deleting them |
| `deployments.<network>.json` and migration files | Nothing; they are version-controlled state and inputs | Deleting or relocating them |
| Contract build outputs (`artifacts/`, `cache/`, `soroban/target/`, `*.wasm`) | Delete freely; rebuild regenerates them | Treating deployment artifacts as build output |

---

## Prohibited shortcuts

These actions are explicitly out of bounds during a disk-pressure response,
regardless of urgency:

- Deleting rows or files backing **live orders**, **recovery jobs**, or
  **encryption keys** to reclaim space. Remediation must complete without any
  of those being removed.
- Removing the relayer's idempotency, transaction-state, refund-ledger, or
  settlement-failure records, or the recovery job store.
- Dropping `audit_log` history (legal hold) or archived order rows.
- Deleting SQLite `-wal`/`-shm` siblings or moving the DB file while any
  coordinator process has it open.
- Deleting cursor files as a first resort instead of archiving them.
- `rm -rf` inside any store directory, `.git`, or the deployments artifact.
- Rotating logs by deleting active files instead of configuring rotation.

If pressure cannot be resolved without one of these, that is an escalation
([Escalation](#escalation)), not a cleanup step.

---

## Non-destructive remediation procedures

Ordered from cheapest and safest to most involved.

### 1. Audit and confirm the target mount

```bash
df -h /var/lib/docker /data 2>/dev/null || df -h
bash scripts/disk-pressure-audit.sh
```

### 2. Reclaim image-layer and build-cache space

```bash
# Dangling layers only; running containers are untouched.
docker image prune -f
docker builder prune -f

# Contract build outputs on a build host (fully derived).
rm -rf artifacts cache forge-cache typechain-types soroban/target
```

Never pair these with `-a` on a host that runs the services unless the image
inventory was checked first.

### 3. Bound container log growth

Set rotation in the Docker daemon config (`/etc/docker/daemon.json`):

```json
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "100m", "max-file": "5" }
}
```

Reload the daemon and restart the service containers in a maintenance window;
existing unbounded log files are only reclaimed on restart. Apply the change to
relayer and resolver containers too — their stdout/stderr is log volume.

### 4. Cap Prometheus TSDB growth

The ops compose already pins `--storage.tsdb.retention.time=7d` and a
retention-size cap. To reclaim faster during an incident, lower the size cap
and let Prometheus compact:

```yaml
command:
  - "--config.file=/etc/prometheus/prometheus.yml"
  - "--storage.tsdb.retention.time=7d"
  - "--storage.tsdb.retention.size=4GB"
```

Apply with `docker compose up -d prometheus` (or the deployment's equivalent),
then watch Prometheus logs for successful compaction.

### 5. Archive relayer event-history batches

```bash
# Report batches past the retention window, change nothing.
bash scripts/disk-pressure-audit.sh

# Move batches older than 30 days to the archive host's directory.
bash scripts/disk-pressure-audit.sh --apply-safe \
  --archive-dir /mnt/archive/wafflefinance/relayer-event-history \
  --archive-older-than-days 30
```

`--apply-safe` never deletes: archive batches are moved (with a `.tar.gz`
copy when `--archive-dir` is on another filesystem), and only `*.tmp` crash
leftovers older than a day inside the known store directories are removed.

### 6. Checkpoint the coordinator's SQLite WAL

Only in a maintenance window, because it briefly blocks writers:

1. Confirm which DB file the coordinator uses: `grep '^DATABASE_URL=' .env`.
2. Stop the coordinator via the rollback runbook's restart procedure
   ([docs/DEPLOYMENT_ROLLBACK_RUNBOOK.md](DEPLOYMENT_ROLLBACK_RUNBOOK.md)).
3. With the service stopped, checkpoint and verify:

   ```bash
   sqlite3 ./wafflefinance.db 'PRAGMA wal_checkpoint(TRUNCATE);'
   sqlite3 ./wafflefinance.db 'PRAGMA integrity_check;'
   ls -lh ./wafflefinance.db*
   ```

4. Restart the coordinator and verify `/health` and `/readyz` return to `ok`.

Never perform this while the process runs, and never delete the `-wal` file to
"reset" it.

### 7. Grow the volume (preferred terminal fix)

See [Capacity expansion](#capacity-expansion).

---

## Capacity expansion

1. Resize the volume or disk backing the affected mount (cloud volume resize,
   LVM extend, or replace the volume with a larger one). Resizing is
   preferred over cleanup because every safe cleanup above is bounded.
2. If a store must move to the new volume (for example the coordinator DB file
   or the relayer stores):
   - Stop the owning service using the rollback runbook's procedure so no
     writer is active.
   - Move the directory with `mv` on the same filesystem, or copy with
     `rsync -a --checksum` across filesystems and keep the original until the
     restart verifies clean.
   - Restart the service and verify: coordinator `/readyz` reports ready, the
     relayer shows no `persist failed` warnings, the resolver reports listener
     progress (`/telemetry`, `/listener-health`).
3. For Postgres-backed coordinators, extend the database host's storage and
   follow its own runbook; the coordinator only needs a restart of its pool if
   connection settings changed.
4. Record the new volume size and the growth signal that triggered expansion
   in the incident ticket so the next threshold can be pre-planned.

---

## Verification and acceptance checklist

- [ ] Every critical data path for coordinator, relayer, resolver, and
      deployment containers is identified in this runbook's inventory tables,
      including SQLite siblings and all cwd-relative relayer stores.
- [ ] Safe cleanup boundaries are explicit per path class, and no remediation
      step requires deleting live orders, recovery jobs, or encryption keys.
- [ ] The audit script runs read-only by default and its `--apply-safe` mode
      is limited to crash-leftover `*.tmp` removal and archive moves.
- [ ] Host disk alert rules exist (`host_disk_pressure` group) with warning,
      critical, fill-rate, and inode coverage, and their annotations point here.
- [ ] A constrained-storage drill has been executed and recorded (below).

---

## Drill: constrained-storage rehearsal

Run this on a disposable host or container with constrained storage; never on
a host serving live orders.

1. Create a small loopback filesystem and mount it where the drill services
   write:

   ```bash
   truncate -s 512M /tmp/waffle-disk.img
   mkfs.ext4 /tmp/waffle-disk.img
   mkdir -p /mnt/waffle-drill
   mount -o loop /tmp/waffle-disk.img /mnt/waffle-drill
   ```

   Container-only alternative: `docker run --storage-opt size=512M …`.

2. Point the drill instance's stores at the constrained mount, e.g. relayer
   options `storageDir: /mnt/waffle-drill/.idempotency-store` (each store takes
   its own `storageDir` option), and coordinator `DATABASE_URL=file:/mnt/waffle-drill/wafflefinance.db`.

3. Fill the mount with synthetic writes until the warning and then critical
   disk alerts fire. Confirm:
   - Alert firing order matches the severity ladder.
   - Relayer logs show the expected `persist failed` warnings and no
     unhandled crashes.
   - Coordinator startup on the constrained mount either runs or fails with
     the documented `FatalStartupError`/`SQLITE_FULL` messages, not a mystery
     crash.

4. Execute the response order end to end: audit script, optional-write pause,
   safe reclamation steps (including `--apply-safe`), volume grow, restart
   verification.

5. Assert the acceptance property: after full remediation, the count of
   `*.json` records in every store directory and the coordinator DB row counts
   (`orders`, `order_events`, `audit_log`) are unchanged relative to the
   pre-drill snapshot. Only `*.tmp` leftovers and archived event-history
   batches may differ.

6. Record the drill in `docs/postmortem/` or the maintenance calendar entry
   ([docs/MAINTENANCE_CALENDAR.md](MAINTENANCE_CALENDAR.md)), then unmount and
   discard the loopback image.

---

## Escalation

If free space remains below the critical threshold after the safe reclamation
steps, or any prohibited shortcut starts to look necessary:

1. Page the on-call platform lead; declare an incident per
   [docs/INCIDENT_RESPONSE_CHECKLIST.md](INCIDENT_RESPONSE_CHECKLIST.md).
2. Freeze non-essential writes (exports, builds) on the affected host.
3. Escalate to infrastructure/storage owners for volume expansion.
4. If relayer idempotency or transaction-state persistence is confirmed lost,
   escalate to engineering as a safety incident, not a capacity ticket: replay
   risk and double-submit exposure must be assessed against on-chain state.
