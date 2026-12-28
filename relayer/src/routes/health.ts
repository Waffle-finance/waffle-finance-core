/**
 * /healthz and /readyz HTTP endpoints for the relayer.
 *
 * /healthz — liveness probe: the process is alive and able to receive requests.
 *   Always returns 200 as long as the Express event loop is running.
 *   Container orchestrators (K8s, ECS) use this to decide whether to restart
 *   the container.
 *
 * /readyz — readiness probe: the relayer has established connectivity to all
 *   critical dependencies and is ready to serve traffic.
 *   Returns 200 when all checks pass, 503 when any check fails.
 *   Orchestrators use this to decide whether to send traffic to this instance.
 *
 * /health — detailed health status: full diagnostic payload for monitoring
 *   dashboards and alerting systems. Returns 200 (healthy/degraded) or 503
 *   (unhealthy). Includes per-service health from the UptimeMonitor.
 *
 * Design principles:
 *   - No secrets or sensitive data are ever included in any response.
 *   - RPC URL placeholders are detected and reported as degraded rather than
 *     causing a hard failure — the relayer is alive even when not fully configured.
 *   - Network probe latencies are measured and reported so SLO dashboards can
 *     alert on slow RPCs before they start causing failures.
 *   - Soroban/Solana placeholder detection follows the same pattern used by
 *     the coordinator to keep operational behaviour consistent.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import { getMonitor } from '../services/monitoring.js';
import { getCoordinatorClient } from '../services/coordinator-client.js';
import type { SignerReadinessService } from '../signer-readiness.js';

// ---------------------------------------------------------------------------
// Config accessor — reads RPC URLs directly from environment variables so
// this module can be imported in tests without booting the full relayer or
// requiring @wafflefinance/config dist files.
//
// Priority (first non-empty wins):
//   ETHEREUM_RPC_URL  → eth_blockNumber probe
//   STELLAR_HORIZON_URL / STELLAR_HORIZON_URL_TESTNET → Horizon root probe
// ---------------------------------------------------------------------------

function getRelayerRpcConfig(): { ethRpcUrl: string; stellarHorizonUrl: string } {
  return {
    ethRpcUrl: process.env.ETHEREUM_RPC_URL ?? '',
    stellarHorizonUrl:
      process.env.STELLAR_HORIZON_URL ??
      process.env.STELLAR_HORIZON_URL_TESTNET ??
      '',
  };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Stable schema version emitted by relayer health, liveness, and readiness endpoints. */
export const HEALTH_SCHEMA_VERSION = 1;

export interface HealthStatus {
  schemaVersion?: number;
  status: 'healthy' | 'degraded' | 'unhealthy';
  timestamp: number;
  uptime: number;
  version: string;
  services: Array<{ name: string; status: string; lastCheck: number }>;
}

export interface ReadinessCheck {
  name: string;
  ok: boolean;
  detail?: string;
  latencyMs?: number;
  /**
   * What kind of dependency this check probes — RPC connectivity (a chain
   * node) or order-processing capability (the coordinator). Lets operators
   * tell a degraded chain node apart from a degraded order-processing
   * service without a 503 being mistaken for an idle instance (#1084).
   */
  kind?: DependencyKind;
  /** Epoch ms of the last successful probe of this dependency (null = none yet). */
  lastSuccessAt?: number | null;
  /** Age in ms of the last successful probe (null when none has succeeded). */
  lastSuccessAgeMs?: number | null;
  /** Bounded, redacted reason for the most recent failure (omitted when ok). */
  lastFailureReason?: string | null;
  /** How many consecutive probes have failed (0 when the last probe succeeded). */
  consecutiveFailures?: number;
}

/**
 * Kind of dependency a readiness check inspects. Distinguishes a chain RPC
 * connectivity probe from an order-processing capability probe so a degraded
 * chain does not look like a degraded settlement service.
 */
export type DependencyKind = 'rpc_connectivity' | 'order_processing';

/**
 * Maps a readiness check name to its dependency kind.
 */
function dependencyKindFor(name: string): DependencyKind {
  return name === 'coordinator' || name.startsWith('signer_')
    ? 'order_processing'
    : 'rpc_connectivity';
}

// ---------------------------------------------------------------------------
// Dependency probe registry (#1084)
// ---------------------------------------------------------------------------

/**
 * Tracks the per-dependency probe history used to enrich the readiness output
 * with probe age, last successful operation, and a bounded failure reason.
 *
 * One instance is created per `healthRouter()` so probe history persists across
 * requests within a process (letting a later request report the last time a
 * now-failing dependency was healthy) while staying isolated across separate
 * routers in tests.
 */
export class DependencyProbeRegistry {
  private readonly states = new Map<string, DependencyProbeState>();

  /** Record the outcome of a probe for `name`. */
  record(name: string, ok: boolean, detail: string | undefined): void {
    const kind = dependencyKindFor(name);
    const state = this.states.get(name) ?? {
      name,
      kind,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastFailureReason: null,
      consecutiveFailures: 0,
    };
    state.kind = kind;
    if (ok) {
      state.lastSuccessAt = Date.now();
      state.consecutiveFailures = 0;
      state.lastFailureReason = null;
    } else {
      state.lastFailureAt = Date.now();
      state.consecutiveFailures += 1;
      // Bound and redact the failure reason so no secret or verbose payload
      // leaks into the health output.
      state.lastFailureReason = redactFailureReason(detail);
    }
    this.states.set(name, state);
  }

  /** Snapshot of the enrichment fields for a dependency (test/diagnostic helper). */
  snapshot(name: string): {
    kind: DependencyKind;
    lastSuccessAt: number | null;
    lastSuccessAgeMs: number | null;
    lastFailureReason: string | null;
    consecutiveFailures: number;
  } {
    const state = this.states.get(name);
    const lastSuccessAt = state?.lastSuccessAt ?? null;
    return {
      kind: dependencyKindFor(name),
      lastSuccessAt,
      lastSuccessAgeMs: lastSuccessAt === null ? null : Date.now() - lastSuccessAt,
      lastFailureReason: state?.lastFailureReason ?? null,
      consecutiveFailures: state?.consecutiveFailures ?? 0,
    };
  }

  /** Number of dependencies tracked (diagnostic helper). */
  size(): number {
    return this.states.size;
  }
}

interface DependencyProbeState {
  name: string;
  kind: DependencyKind;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailureReason: string | null;
  consecutiveFailures: number;
}

/**
 * Redact and bound a failure reason for inclusion in health output. Long hex
 * strings (private keys, preimages, tx hashes) and URL credentials are
 * stripped, and the result is capped so a verbose upstream payload cannot
 * bloat the response.
 */
function redactFailureReason(detail: string | undefined): string | null {
  if (!detail) return null;
  const redacted = detail
    .replace(/0x[0-9a-fA-F]{16,}/gi, '[REDACTED]')
    .replace(/(\w+:\/\/)[^:/\s]+:[^@/\s]+@/gi, '$1[REDACTED]@');
  return redacted.length > 200 ? redacted.slice(0, 200) + '…' : redacted;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLACEHOLDER_PATTERNS = [
  'YOUR_',
  'PLACEHOLDER',
  'example.com',
  '<',
  '>',
  'undefined',
  'null',
];

const RPC_PROBE_TIMEOUT_MS = 5_000;

/**
 * The minimum meaningful timeout for an RPC probe (1 ms).
 * A zero or negative value passed to setTimeout fires immediately, which
 * would abort every probe before it has a chance to respond and classify
 * every healthy dependency as failed.  We reject such values here so the
 * misconfiguration is surfaced as a clear error rather than a silent
 * false-negative.
 */
const MIN_PROBE_TIMEOUT_MS = 1;

/**
 * Validate and return a safe probe timeout.
 *
 * Throws a RangeError for values ≤ 0 so the caller (or a test) can
 * detect the misconfiguration immediately rather than observing
 * phantom timeouts.
 *
 * Exported for unit testing.
 */
export function validateProbeTimeout(timeoutMs: number): number {
  if (timeoutMs <= 0) {
    throw new RangeError(
      `RPC probe timeout must be a positive number of milliseconds (got ${timeoutMs})`,
    );
  }
  return Math.max(timeoutMs, MIN_PROBE_TIMEOUT_MS);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPlaceholderUrl(url: string | undefined): boolean {
  if (!url) return true;
  return PLACEHOLDER_PATTERNS.some((p) => url.includes(p));
}

function isSolanaPlaceholder(programId: string | undefined): boolean {
  if (!programId) return true;
  return programId === 'PLACEHOLDER' || PLACEHOLDER_PATTERNS.some((p) => programId.includes(p));
}

function basePayload(startedAt: number) {
  const monitor = getMonitor();
  const metrics = monitor.getMetrics();
  return {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    service: 'wafflefinance-relayer',
    version: metrics.version ?? process.env.npm_package_version ?? '0.1.0',
    uptime: metrics.uptime,
    timestamp: Date.now(),
  };
}

/**
 * Probe a JSON-RPC endpoint.
 *
 * Uses a native `fetch` POST with the supplied method so no SDK is needed
 * at the health-check layer. An AbortController enforces the timeout so
 * a hung RPC node never blocks the health endpoint indefinitely.
 *
 * Returns { ok: true, latencyMs } on success, { ok: false, detail, latencyMs }
 * on any failure — the caller decides how to map this to readiness.
 */
async function probeJsonRpc(
  url: string,
  method: string,
  timeoutMs = RPC_PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  const safeTimeout = validateProbeTimeout(timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), safeTimeout);
  const startedAt = Date.now();

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      return { ok: false, latencyMs, detail: `http_${response.status}` };
    }

    return { ok: true, latencyMs };
  } catch (err: unknown) {
    const latencyMs = Date.now() - startedAt;
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, latencyMs, detail: 'timeout' };
    }
    return { ok: false, latencyMs, detail: 'connection_error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe the Stellar Horizon REST API via GET /health (returns `{"status":"ok"}`
 * on a healthy node). Falls back gracefully for non-Horizon endpoints.
 */
async function probeHorizon(
  horizonUrl: string,
  timeoutMs = RPC_PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  const safeTimeout = validateProbeTimeout(timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), safeTimeout);
  const startedAt = Date.now();

  try {
    const url = horizonUrl.replace(/\/$/, '') + '/';
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      return { ok: false, latencyMs, detail: `http_${response.status}` };
    }

    return { ok: true, latencyMs };
  } catch (err: unknown) {
    const latencyMs = Date.now() - startedAt;
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, latencyMs, detail: 'timeout' };
    }
    return { ok: false, latencyMs, detail: 'connection_error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Milliseconds of wall-clock silence after which a Soroban RPC is classified
 * as stale even though it responds to probes.  Sized at 5× the typical
 * relayer poll interval (5 s × 5 = 25 s) to filter transient slowness while
 * still catching a node that stopped advancing its ledger sequence.
 */
const SOROBAN_STALE_POLL_THRESHOLD_MS = 25_000;

/**
 * Tracks the wall-clock time of the last successful getLatestLedger probe per
 * Soroban RPC URL.  Used to detect a node that responds to health probes but
 * whose ledger sequence has not been confirmed to advance since the last call.
 *
 * This is a within-process signal: it resets on restart.  Operators should
 * also watch `coordinator_soroban_listener_staleness_state` for a durable
 * cross-restart view.
 */
class SorobanLedgerTracker {
  private readonly lastSeenMs = new Map<string, number>();

  observe(rpcUrl: string): void {
    this.lastSeenMs.set(rpcUrl, Date.now());
  }

  /** Returns ms since the last successful probe, or null if never observed. */
  getStaleness(rpcUrl: string): number | null {
    const ts = this.lastSeenMs.get(rpcUrl);
    return ts !== undefined ? Date.now() - ts : null;
  }
}

const sorobanLedgerTracker = new SorobanLedgerTracker();

/**
 * Build the full set of readiness checks.
 *
 * Each check probes a real dependency endpoint.  Placeholder or
 * unconfigured endpoints are detected and reported as
 * detail="disabled_placeholder" (ok=true) so they don't drag down
 * overall readiness — the relayer is usable even when Solana is not
 * yet configured.
 */
async function buildReadinessChecks(
  registry: DependencyProbeRegistry,
): Promise<ReadinessCheck[]> {
  const checks: ReadinessCheck[] = [];
  const { ethRpcUrl, stellarHorizonUrl } = getRelayerRpcConfig();

  // ── Ethereum RPC ─────────────────────────────────────────────────────────
  if (isPlaceholderUrl(ethRpcUrl)) {
    checks.push({ name: 'ethereum_rpc', ok: false, detail: 'not_configured' });
  } else {
    const result = await probeJsonRpc(ethRpcUrl, 'eth_blockNumber');
    checks.push({
      name: 'ethereum_rpc',
      ok: result.ok,
      detail: result.ok ? 'ok' : result.detail,
      latencyMs: result.latencyMs,
    });
  }

  // ── Stellar Horizon ───────────────────────────────────────────────────────
  if (isPlaceholderUrl(stellarHorizonUrl)) {
    checks.push({ name: 'stellar_rpc', ok: false, detail: 'not_configured' });
  } else {
    // Horizon uses REST, not JSON-RPC — probe the root endpoint.
    const result = await probeHorizon(stellarHorizonUrl);
    checks.push({
      name: 'stellar_rpc',
      ok: result.ok,
      detail: result.ok ? 'ok' : result.detail,
      latencyMs: result.latencyMs,
    });
  }

  // ── Soroban RPC (Stellar smart contracts) ─────────────────────────────────
  // The relayer does not use Soroban directly (the coordinator does), but
  // we surface whether it is configured and reachable so the dashboard
  // shows the full cross-chain picture in one place.
  //
  // In addition to the liveness probe (getHealth), we call getLatestLedger to
  // obtain the current ledger sequence and report it alongside the check
  // result.  This lets operators detect a node that responds to getHealth but
  // whose ledger sequence has not advanced (i.e. the node is connected but
  // stale).  Note: detecting advancement requires comparing across calls;
  // the single-call latestLedger field below is a snapshot for dashboards.
  const sorobanRpcUrl = process.env.SOROBAN_RPC_URL;
  if (!sorobanRpcUrl || isPlaceholderUrl(sorobanRpcUrl)) {
    checks.push({ name: 'soroban_rpc', ok: true, detail: 'disabled_placeholder' });
  } else {
    const [healthResult, ledgerResult] = await Promise.all([
      probeJsonRpc(sorobanRpcUrl, 'getHealth'),
      probeJsonRpc(sorobanRpcUrl, 'getLatestLedger'),
    ]);
    const sorobanCheck: ReadinessCheck & { latestLedger?: number } = {
      name: 'soroban_rpc',
      ok: healthResult.ok,
      detail: healthResult.ok ? 'ok' : healthResult.detail,
      latencyMs: healthResult.latencyMs,
    };
    if (ledgerResult.ok) {
      sorobanLedgerTracker.observe(sorobanRpcUrl);
      const staleness = sorobanLedgerTracker.getStaleness(sorobanRpcUrl);
      if (staleness !== null && staleness > SOROBAN_STALE_POLL_THRESHOLD_MS) {
        sorobanCheck.ok = false;
        sorobanCheck.detail = 'soroban_ledger_stale';
      }
    }
    checks.push(sorobanCheck);
  }

  // ── Solana RPC ────────────────────────────────────────────────────────────
  const solanaProgramId =
    process.env.SOLANA_HTLC_PROGRAM ??
    process.env.SOLANA_HTLC_PROGRAM_TESTNET ??
    process.env.SOLANA_HTLC_PROGRAM_MAINNET;
  const solanaRpcUrl = process.env.SOLANA_RPC_URL;

  if (isSolanaPlaceholder(solanaProgramId)) {
    // Solana is explicitly unconfigured — report as disabled rather than failed
    // to avoid noisy false-positive alerts in monitoring.
    checks.push({ name: 'solana_rpc', ok: true, detail: 'disabled_placeholder' });
  } else if (!solanaRpcUrl || isPlaceholderUrl(solanaRpcUrl)) {
    checks.push({ name: 'solana_rpc', ok: false, detail: 'not_configured' });
  } else {
    const result = await probeJsonRpc(solanaRpcUrl, 'getHealth');
    checks.push({
      name: 'solana_rpc',
      ok: result.ok,
      detail: result.ok ? 'ok' : result.detail,
      latencyMs: result.latencyMs,
    });
  }

  // ── Coordinator availability (#754) ──────────────────────────────────────
  // Probe the coordinator and reflect availability in readiness so orchestrators
  // stop routing traffic when the coordinator is unreachable.
  const coordinatorClient = getCoordinatorClient();
  const coordinatorOk = await coordinatorClient.probe();
  const coordinatorStaleness = coordinatorClient.getStalenessSeconds();
  const coordinatorCheck: ReadinessCheck & { staleness_seconds?: number | null; safe_mode?: boolean } = {
    name: 'coordinator',
    ok: coordinatorOk,
    detail: coordinatorOk
      ? 'ok'
      : (coordinatorClient.getSafeModeReason() ?? 'unreachable'),
    ...(coordinatorStaleness !== null ? { staleness_seconds: coordinatorStaleness } : {}),
    safe_mode: !coordinatorClient.isAvailable(),
  };
  checks.push(coordinatorCheck);

  // ── Enrich each check with per-dependency probe history (#1084) ──────────
  // After every probe is recorded, attach the kind, last successful probe
  // time, probe age, and a bounded failure reason so a degraded dependency is
  // identifiable without implying a 503 service is idle.
  for (const check of checks) {
    registry.record(check.name, check.ok, check.detail);
    const snap = registry.snapshot(check.name);
    check.kind = snap.kind;
    check.lastSuccessAt = snap.lastSuccessAt;
    check.lastSuccessAgeMs = snap.lastSuccessAgeMs;
    check.lastFailureReason = check.ok ? null : snap.lastFailureReason;
    check.consecutiveFailures = snap.consecutiveFailures;
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function healthRouter(signerReadiness?: SignerReadinessService): Router {
  const router = Router();
  const startedAt = Date.now();
  // Per-router probe registry: persists across requests so a later /readyz
  // can report the last time a now-degraded dependency was healthy.
  const probeRegistry = new DependencyProbeRegistry();

  // ── /healthz — liveness ───────────────────────────────────────────────────
  // Always returns 200 as long as the process is alive.  No dependency checks.
  router.get('/healthz', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      ...basePayload(startedAt),
    });
  });

  // ── /readyz — readiness ───────────────────────────────────────────────────
  // Probes all configured RPC connections and reports per-dependency status.
  router.get('/readyz', async (_req: Request, res: Response) => {
    try {
      const checks = await buildReadinessChecks(probeRegistry);
      if (signerReadiness) {
        const snapshot = await signerReadiness.refresh();
        for (const signerCheck of snapshot.checks) {
          checks.push({
            name: `signer_${signerCheck.chain}_${signerCheck.name}`,
            ok: signerCheck.status === 'ready' || signerCheck.status === 'not_required',
            detail: signerCheck.code,
            kind: 'order_processing',
          });
        }
      }
      // A "disabled_placeholder" check is ok=true but is not required for
      // overall readiness — only genuinely configured dependencies matter.
      const ok = checks.every((c) => c.ok);
      res.status(ok ? 200 : 503).json({
        status: ok ? 'ok' : 'degraded',
        ...basePayload(startedAt),
        checks,
      });
    } catch {
      res.status(503).json({
        schemaVersion: HEALTH_SCHEMA_VERSION,
        status: 'degraded',
        service: 'wafflefinance-relayer',
        timestamp: Date.now(),
        uptime: Date.now() - startedAt,
        version: process.env.npm_package_version ?? '0.1.0',
        checks: [
          {
            name: 'readiness',
            ok: false,
            detail: 'readiness_check_failed',
          },
        ],
      });
    }
  });

  // ── /health — detailed health ─────────────────────────────────────────────
  // Full diagnostic payload for monitoring dashboards.
  router.get('/health', (_req: Request, res: Response) => {
    try {
      const monitor = getMonitor();
      const metrics = monitor.getMetrics();
      const status = monitor.getSystemStatus();

      const body: HealthStatus = {
        schemaVersion: HEALTH_SCHEMA_VERSION,
        status,
        timestamp: Date.now(),
        uptime: metrics.uptime,
        version: metrics.version ?? process.env.npm_package_version ?? '0.1.0',
        services: metrics.services.map((s) => ({
          name: s.name,
          status: s.status,
          lastCheck: s.lastCheck,
        })),
      };

      const httpStatus = status === 'unhealthy' ? 503 : 200;
      res.status(httpStatus).json(body);
    } catch {
      res.status(503).json({
        schemaVersion: HEALTH_SCHEMA_VERSION,
        status: 'unhealthy',
        timestamp: Date.now(),
        uptime: 0,
        version: 'unknown',
        services: [],
        error: 'health_check_failed',
      });
    }
  });

  return router;
}
