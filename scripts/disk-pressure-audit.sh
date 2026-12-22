#!/usr/bin/env bash
# Disk-pressure audit for the WaffleFinance monorepo (issue #1320 companion).
#
# Purpose
# -------
# Read-first inventory of every persistent path used by the coordinator,
# relayer, resolver, and deployment/ops containers, plus the free-space and
# archive-age signals described in docs/DISK_PRESSURE_RUNBOOK.md.
#
# Safety contract
# ---------------
#   Default mode changes NOTHING. It reads, counts, and reports.
#   --apply-safe performs exactly two whitelisted actions:
#     1. Removes crash-leftover `*.tmp` files older than --tmp-older-than-hours
#        (default 24h) inside the known relayer/resolver store directories.
#        Live records (`*.json`) are never touched.
#     2. Moves relayer event-history archive batches older than
#        --archive-older-than-days (default 30) into --archive-dir, copying
#        first when the archive lives on another filesystem so the source is
#        never left without an off-host copy.
#   It never deletes coordinator database files, relayer durable stores,
#   cursor records, secrets, or deployment artifacts. See the "Safe cleanup
#   boundaries" table in docs/DISK_PRESSURE_RUNBOOK.md before extending it.

set -euo pipefail

# ── Defaults ──────────────────────────────────────────────────────────────────

WARN_FREE_PCT="${WARN_FREE_PCT:-20}"
CRIT_FREE_PCT="${CRIT_FREE_PCT:-10}"
TMP_OLDER_THAN_HOURS="${TMP_OLDER_THAN_HOURS:-24}"
ARCHIVE_OLDER_THAN_DAYS="${ARCHIVE_OLDER_THAN_DAYS:-30}"

ROOT=""
APPLY_SAFE=0
JSON=0
ARCHIVE_DIR=""

usage() {
  cat <<'EOF'
Usage: disk-pressure-audit.sh [--root DIR] [--json] [--apply-safe]
                [--archive-dir DIR] [--archive-older-than-days N]
                [--tmp-older-than-hours N] [--warn-free-pct N] [--crit-free-pct N]

  --root DIR        Repository root to audit (default: parent of scripts/).
  --json            Emit a machine-readable report instead of prose.
  --apply-safe      Perform only the whitelisted safe actions described in
                    docs/DISK_PRESSURE_RUNBOOK.md (tmp leftovers + archive moves).
  --archive-dir DIR Destination for event-history archive batches moved by
                    --apply-safe. Required for the archive action; the
                    directory must already exist or be creatable.
  --archive-older-than-days N   Archive batches older than N days (default 30).
  --tmp-older-than-hours N      Crash-leftover tmp files older than N hours
                                (default 24).
  --warn-free-pct N / --crit-free-pct N
                                Free-percentage thresholds used for the exit
                                status (defaults 20 / 10).

Exit codes: 0 ok; 2 warning threshold breached; 3 critical threshold breached.
EOF
}

log()  { printf '%s\n' "$*"; }
jlog() { printf '%s\n' "$*"; }

# Resolve a persistent path (file or directory) relative to the repo root when
# it exists, otherwise report it as absent. Never creates anything.
describe_store() {
  local label="$1" dir="$2"
  if [[ -d "$dir" ]]; then
    local size files
    size="$(du -sh "$dir" 2>/dev/null | awk '{print $1}')"
    files="$(find "$dir" -maxdepth 1 -type f -name '*.json' 2>/dev/null | wc -l | tr -d ' ')"
    if [[ "$JSON" -eq 1 ]]; then
      jlog "{\"kind\":\"store\",\"label\":\"$label\",\"path\":\"$dir\",\"size\":\"$size\",\"records\":$files,\"present\":true,\"type\":\"dir\"}"
    else
      log "  $label"
      log "    path:     $dir"
      log "    size:     $size   records (*.json): $files"
    fi
  elif [[ -f "$dir" ]]; then
    local fsize
    fsize="$(du -h "$dir" 2>/dev/null | awk '{print $1}')"
    if [[ "$JSON" -eq 1 ]]; then
      jlog "{\"kind\":\"store\",\"label\":\"$label\",\"path\":\"$dir\",\"size\":\"$fsize\",\"present\":true,\"type\":\"file\"}"
    else
      log "  $label"
      log "    path:     $dir (file, $fsize)"
    fi
  else
    if [[ "$JSON" -eq 1 ]]; then
      jlog "{\"kind\":\"store\",\"label\":\"$label\",\"path\":\"$dir\",\"present\":false}"
    else
      log "  $label"
      log "    path:     $dir (absent)"
    fi
  fi
}

# Free-space evaluation for a mount point. Echoes "pct free" and sets globals
# used for the exit status.
MOUNT_WORST_PCT=100
evaluate_free_space() {
  local mount="$1" line pct avail size
  line="$(df -P "$mount" 2>/dev/null | tail -n 1 || true)"
  if [[ -z "$line" ]]; then
    if [[ "$JSON" -eq 1 ]]; then
      jlog "{\"kind\":\"mount\",\"mount\":\"$mount\",\"status\":\"unavailable\"}"
    else
      log "  mount $mount: df unavailable"
    fi
    return 0
  fi
  avail="$(awk '{print $4}' <<<"$line")"
  size="$(awk '{print $2}' <<<"$line")"
  if [[ -n "$size" && "$size" -gt 0 ]]; then
    pct=$(( avail * 100 / size ))
  else
    pct=100
  fi
  if (( pct < MOUNT_WORST_PCT )); then MOUNT_WORST_PCT=$pct; fi
  if [[ "$JSON" -eq 1 ]]; then
    jlog "{\"kind\":\"mount\",\"mount\":\"$mount\",\"freePct\":$pct,\"availKb\":$avail,\"sizeKb\":$size}"
  else
    log "  mount $mount: ${pct}% free"
  fi
}

# ── Argument parsing ──────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root)                     ROOT="$2"; shift 2 ;;
    --json)                     JSON=1; shift ;;
    --apply-safe)               APPLY_SAFE=1; shift ;;
    --archive-dir)             ARCHIVE_DIR="$2"; shift 2 ;;
    --archive-older-than-days) ARCHIVE_OLDER_THAN_DAYS="$2"; shift 2 ;;
    --tmp-older-than-hours)     TMP_OLDER_THAN_HOURS="$2"; shift 2 ;;
    --warn-free-pct)            WARN_FREE_PCT="$2"; shift 2 ;;
    --crit-free-pct)            CRIT_FREE_PCT="$2"; shift 2 ;;
    -h|--help)                  usage; exit 0 ;;
    *)                          usage >&2; exit 64 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"

if [[ ! -d "$ROOT" ]]; then
  echo "error: root directory not found: $ROOT" >&2
  exit 64
fi

# ── Inventory (read-only) ─────────────────────────────────────────────────────

if [[ "$JSON" -ne 1 ]]; then
  log "# Disk-pressure audit — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  log "# root: $ROOT"
  log "# mode: $([[ $APPLY_SAFE -eq 1 ]] && echo 'apply-safe (whitelisted actions only)' || echo 'read-only')"
  log ""
fi

# Mounts that carry service or container data; missing ones are skipped.
if [[ "$JSON" -ne 1 ]]; then log "## Filesystem headroom"; fi
for m in "/" "$ROOT" "${ARCHIVE_DIR:-}"; do
  [[ -n "$m" ]] && evaluate_free_space "$m"
done

# Coordinator persistent paths.
COORD_DB_URL="${DATABASE_URL:-file:./wafflefinance.db}"
if [[ "$COORD_DB_URL" == postgres://* || "$COORD_DB_URL" == postgresql://* ]]; then
  if [[ "$JSON" -eq 1 ]]; then
    jlog "{\"kind\":\"coordinatorDatabase\",\"backend\":\"postgres\",\"urlScheme\":\"postgres\"}"
  else
    log "  coordinator database backend: postgres (external volume; see docs/DISK_PRESSURE_RUNBOOK.md)"
  fi
  COORD_DB_PATH=""
else
  COORD_DB_PATH="${COORD_DB_URL#file:}"
fi
if [[ "$JSON" -ne 1 ]]; then log ""; log "## Coordinator"; fi
if [[ -n "$COORD_DB_PATH" ]]; then
  describe_store "sqlite database (${COORD_DB_URL})" "$ROOT/$COORD_DB_PATH"
  describe_store "sqlite WAL sibling"               "$ROOT/${COORD_DB_PATH}-wal"
  describe_store "sqlite SHM sibling"                "$ROOT/${COORD_DB_PATH}-shm"
fi
describe_store "migrations (startup inputs)"       "$ROOT/coordinator/migrations"
describe_store "deployment artifact (state, never delete)" "$ROOT/deployments.testnet.json"

# Relayer durable stores — all resolved from the relayer working directory.
if [[ "$JSON" -ne 1 ]]; then log ""; log "## Relayer"; fi
for entry in \
  "idempotency store:.idempotency-store" \
  "transaction-state store:.tx-state-store" \
  "settlement-failure store:.settlement-failures" \
  "refund ledger:.refund-ledger" \
  "stellar proof ledger:.stellar-proof-ledger" \
  "numeric cursor store:.cursor" \
  "event history (incl. archives):event-history"; do
  label="${entry%%:*}"
  dir="${entry#*:}"
  describe_store "$label" "$ROOT/relayer/$dir"
done

# Resolver persistent paths.
if [[ "$JSON" -ne 1 ]]; then log ""; log "## Resolver"; fi
describe_store "soroban cursor store" "$ROOT/resolver/.soroban-cursor"

# Deployment / ops container data.
if [[ "$JSON" -ne 1 ]]; then log ""; log "## Deployment and ops containers"; fi
for entry in \
  "prometheus config (retention source):coordinator/ops/docker-compose.yml" \
  "coordinator alert rules:coordinator/ops/coordinator-alerts.yml" \
  "resolver alert rules:resolver/ops/resolver-alerts.yml"; do
  label="${entry%%:*}"
  dir="${entry#*:}"
  describe_store "$label" "$ROOT/$dir"
done

# Rebuildable build outputs — safe-to-reclaim classes, reported for planning.
if [[ "$JSON" -ne 1 ]]; then log ""; log "## Rebuildable build outputs (safe to reclaim)"; fi
for d in artifacts cache forge-cache typechain-types soroban/target frontend/dist coordinator/dist relayer/dist resolver/dist; do
  describe_store "$d" "$ROOT/$d"
done

# Large-file scan over the repo, skipping derived/noise trees.
if [[ "$JSON" -ne 1 ]]; then log ""; log "## Files larger than 100 MiB (excluding node_modules/.git/target/dist)"; fi
found_large=0
while IFS= read -r -d '' f; do
  found_large=1
  size="$(du -h "$f" | awk '{print $1}')"
  if [[ "$JSON" -eq 1 ]]; then
    jlog "{\"kind\":\"largeFile\",\"path\":\"$f\",\"size\":\"$size\"}"
  else
    log "  $size  $f"
  fi
done < <(find "$ROOT" \
  \( -name node_modules -o -name .git -o -name target -o -name dist -o -name coverage \) -prune -o \
  -type f -size +100M -print0 2>/dev/null)
if [[ "$found_large" -eq 0 && "$JSON" -ne 1 ]]; then
  log "  none"
fi

# Crash-leftover tmp files inside the known store directories.
STORE_DIRS=(
  "$ROOT/relayer/.idempotency-store"
  "$ROOT/relayer/.tx-state-store"
  "$ROOT/relayer/.settlement-failures"
  "$ROOT/relayer/.refund-ledger"
  "$ROOT/relayer/.stellar-proof-ledger"
  "$ROOT/relayer/.cursor"
  "$ROOT/resolver/.soroban-cursor"
)
TMP_HITS=()
for d in "${STORE_DIRS[@]}"; do
  [[ -d "$d" ]] || continue
  while IFS= read -r -d '' f; do
    TMP_HITS+=("$f")
  done < <(find "$d" -maxdepth 1 -type f -name '*.tmp' -mmin +"$(( TMP_OLDER_THAN_HOURS * 60 ))" -print0 2>/dev/null)
done
if [[ "$JSON" -eq 1 ]]; then
  jlog "{\"kind\":\"tmpLeftovers\",\"count\":${#TMP_HITS[@]}}"
elif [[ ${#TMP_HITS[@]} -eq 0 ]]; then
  log ""; log "## Crash-leftover tmp files: none"
else
  log ""; log "## Crash-leftover tmp files (older than ${TMP_OLDER_THAN_HOURS}h)"
  for f in "${TMP_HITS[@]}"; do log "  $f"; done
fi

# Event-history archive batches past the retention window.
ARCHIVE_DIR_REL="$ROOT/relayer/event-history/archives"
ARCHIVE_HITS=()
if [[ -d "$ARCHIVE_DIR_REL" ]]; then
  while IFS= read -r -d '' f; do
    ARCHIVE_HITS+=("$f")
  done < <(find "$ARCHIVE_DIR_REL" -maxdepth 1 -type f -name '*.json' -mtime +"$ARCHIVE_OLDER_THAN_DAYS" -print0 2>/dev/null)
fi
if [[ "$JSON" -eq 1 ]]; then
  jlog "{\"kind\":\"archiveBatchesPastRetention\",\"count\":${#ARCHIVE_HITS[@]}}"
elif [[ ${#ARCHIVE_HITS[@]} -eq 0 ]]; then
  log "## Event-history archive batches past ${ARCHIVE_OLDER_THAN_DAYS}d: none"
else
  log "## Event-history archive batches past ${ARCHIVE_OLDER_THAN_DAYS}d"
  for f in "${ARCHIVE_HITS[@]}"; do log "  $f"; done
fi

# ── Optional whitelisted actions ──────────────────────────────────────────────

if [[ "$APPLY_SAFE" -eq 1 ]]; then
  # Action 1: remove stale crash-leftover tmp files only.
  if [[ ${#TMP_HITS[@]} -gt 0 ]]; then
    for f in "${TMP_HITS[@]}"; do
      if [[ "$JSON" -eq 1 ]]; then
        jlog "{\"kind\":\"action\",\"action\":\"removeTmp\",\"path\":\"$f\"}"
      else
        log "removing stale tmp leftover: $f"
      fi
      rm -f -- "$f"
    done
  fi

  # Action 2: move (or copy-then-move) archive batches past retention.
  if [[ ${#ARCHIVE_HITS[@]} -gt 0 ]]; then
    if [[ -z "$ARCHIVE_DIR" ]]; then
      echo "error: --apply-safe found ${#ARCHIVE_HITS[@]} archive batches but --archive-dir was not provided; nothing was moved" >&2
      exit 64
    fi
    mkdir -p -- "$ARCHIVE_DIR"
    for f in "${ARCHIVE_HITS[@]}"; do
      dest="$ARCHIVE_DIR/$(basename "$f")"
      if [[ "$JSON" -eq 1 ]]; then
        jlog "{\"kind\":\"action\",\"action\":\"archiveMove\",\"from\":\"$f\",\"to\":\"$dest\"}"
      else
        log "archiving batch: $f -> $dest"
      fi
      if [[ "$(stat -c %d "$ARCHIVE_DIR" 2>/dev/null)" == "$(stat -c %d "$(dirname "$f")" 2>/dev/null)" \
            && -n "$(stat -c %d "$ARCHIVE_DIR" 2>/dev/null)" ]]; then
        # Same device: a plain move is atomic and leaves one copy.
        mv -- "$f" "$dest"
      else
        # Cross-filesystem move: copy, verify byte equality, then remove the
        # source so the archive always holds exactly one complete copy. A failed
        # cmp aborts before the source removal.
        cp -- "$f" "$dest"
        cmp -s -- "$f" "$dest"
        rm -f -- "$f"
      fi
    done
  fi
fi

# ── Exit status reflects headroom, not findings ───────────────────────────────

if [[ "$JSON" -eq 1 ]]; then
  jlog "{\"kind\":\"summary\",\"worstFreePct\":$MOUNT_WORST_PCT,\"warnFreePct\":$WARN_FREE_PCT,\"critFreePct\":$CRIT_FREE_PCT}"
else
  log ""
  log "# worst observed free space: ${MOUNT_WORST_PCT}% (warning < ${WARN_FREE_PCT}%, critical < ${CRIT_FREE_PCT}%)"
fi

if   (( MOUNT_WORST_PCT < CRIT_FREE_PCT )); then exit 3
elif (( MOUNT_WORST_PCT < WARN_FREE_PCT )); then exit 2
fi
exit 0
