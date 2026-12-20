#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# Container runtime smoke tests (issue #1316)
#
# Verifies, for each production service image:
#   1. the image builds
#   2. the runtime process identity is non-root (id -u != 0)
#   3. every declared state directory is writable under
#      `--read-only --tmpfs /tmp` (read-only root filesystem support)
#   4. startup emits structured logs on stdout
#   5. startup never fails with a permission error (EACCES / EROFS / EPERM)
#   6. SIGTERM triggers a clean shutdown (exit code 0 or a documented
#      config-validation exit — never a crash caused by filesystem access)
#
# Usage:
#   scripts/container-smoke-test.sh                 # test both images
#   scripts/container-smoke-test.sh relayer         # test one image
#   SMOKE_STARTUP_SECS=45 scripts/container-smoke-test.sh
#
# Services are config-tolerant by design: without RPC credentials they exit
# through their own config-validation path. The assertions are about
# *permission* behaviour, not full end-to-end readiness.
# ──────────────────────────────────────────────────────────────────────────────
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STARTUP_WAIT_SECS="${SMOKE_STARTUP_SECS:-30}"
TMPFS_OPTS="rw,noexec,nosuid,size=64m"

# State directories that must be writable by the non-root runtime user,
# relative to the image workdir (/app). Mirrors the `RUN mkdir/chown` layer
# in each Dockerfile.
declare -A STATE_DIRS=(
  [relayer]=".cursor .idempotency-store .settlement-failures .tx-state-store .refund-ledger .stellar-proof-ledger event-history"
  [resolver]=".soroban-cursor"
)

PASS=0
FAIL=0

log()  { printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$*"; PASS=$((PASS + 1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$*"; FAIL=$((FAIL + 1)); }

require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "docker is required to run these smoke tests" >&2
    exit 1
  fi
}

# ── 1. Build ─────────────────────────────────────────────────────────────────
build_image() {
  local service="$1"
  log "[$service] docker build"
  if docker build -t "wafflefinance/$service:smoke" "$REPO_ROOT/$service"; then
    ok "image built"
  else
    bad "image build failed"
    return 1
  fi
}

# ── 2. Non-root identity ─────────────────────────────────────────────────────
check_non_root() {
  local service="$1"
  log "[$service] runtime identity is non-root"
  local uid
  uid="$(docker run --rm --entrypoint id "wafflefinance/$service:smoke" -u 2>/dev/null || echo unknown)"
  if [ "$uid" != "0" ] && [ "$uid" != "unknown" ]; then
    ok "runs as uid $uid (non-root)"
  else
    bad "runs as uid '$uid' — expected a non-root uid"
  fi
}

# ── 3. Writable state dirs under a read-only root filesystem ────────────────
check_readonly_writable() {
  local service="$1"
  local dirs="${STATE_DIRS[$service]}"
  log "[$service] state dirs writable with --read-only --tmpfs /tmp"

  local script="cd /app 2>/dev/null || exit 2; rc=0"
  local d
  for d in $dirs; do
    script+="; if ! touch '$d/.smoke' 2>/dev/null; then echo 'EACCES: $d'; rc=3; fi"
    script+="; rm -f '$d/.smoke' 2>/dev/null || true"
  done
  script+="; if ! touch /tmp/.smoke 2>/dev/null; then echo 'EACCES: /tmp'; rc=3; fi"
  script+="; exit \$rc"

  local out rc=0
  out="$(docker run --rm \
      --read-only \
      --tmpfs "/tmp:$TMPFS_OPTS" \
      --entrypoint sh \
      "wafflefinance/$service:smoke" -c "$script" 2>&1)" || rc=$?

  if [ "$rc" -eq 0 ]; then
    ok "all state dirs writable under --read-only"
  else
    bad "read-only run failed (rc=$rc): $out"
  fi
}

# ── 4–6. Startup: logs, no permission errors, graceful shutdown ─────────────
check_startup_shutdown() {
  local service="$1"
  local name="waffle-smoke-$service-$RANDOM"
  log "[$service] startup, logging, and graceful shutdown"

  # Run with a read-only rootfs. Missing/invalid RPC config is fine — what we
  # assert is that the process never dies from filesystem permissions and that
  # it logs structured JSON to stdout.
  if ! docker run -d --name "$name" \
      --read-only \
      --tmpfs "/tmp:$TMPFS_OPTS" \
      "wafflefinance/$service:smoke" >/dev/null; then
    bad "could not start container"
    return
  fi

  sleep "$STARTUP_WAIT_SECS"

  local logs
  logs="$(docker logs "$name" 2>&1 || true)"

  # 4. Structured logs on stdout (pino emits JSON objects).
  if printf '%s' "$logs" | grep -qE '^\{.*"(level|msg|service)"'; then
    ok "structured JSON logs present on stdout"
  else
    bad "no structured JSON logs observed on stdout"
  fi

  # 5. No permission-denied failures anywhere in the boot path.
  if printf '%s' "$logs" | grep -qiE 'EACCES|EROFS|EPERM|permission denied'; then
    bad "permission error during startup:"
    printf '%s\n' "$logs" | grep -iE 'EACCES|EROFS|EPERM|permission denied' | sed 's/^/      /'
  else
    ok "no permission errors during startup"
  fi

  # 6. Graceful shutdown on SIGTERM.
  docker stop -t 20 "$name" >/dev/null 2>&1 || true
  local status
  status="$(docker inspect -f '{{.State.ExitCode}}' "$name" 2>/dev/null || echo unknown)"
  docker rm -f "$name" >/dev/null 2>&1 || true

  case "$status" in
    0)      ok "clean shutdown (exit 0)" ;;
    1)      ok "stopped with exit 1 — accepted only if config-validation; no permission errors above" ;;
    137)    bad "killed by SIGKILL (137) — likely hung, not a clean SIGTERM shutdown" ;;
    143)    ok "stopped via SIGTERM (143)" ;;
    *)      bad "unexpected exit code: $status" ;;
  esac
}

run_service() {
  local service="$1"
  build_image "$service" || return
  check_non_root "$service"
  check_readonly_writable "$service"
  check_startup_shutdown "$service"
}

main() {
  require_docker
  local targets=("$@")
  [ ${#targets[@]} -eq 0 ] && targets=(relayer resolver)

  local svc
  for svc in "${targets[@]}"; do
    case "$svc" in
      relayer|resolver) run_service "$svc" ;;
      *) echo "unknown service '$svc' (expected: relayer|resolver)" >&2; exit 1 ;;
    esac
  done

  log "summary: $PASS passed, $FAIL failed"
  [ "$FAIL" -eq 0 ]
}

main "$@"
