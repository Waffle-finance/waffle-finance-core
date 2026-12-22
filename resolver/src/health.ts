import { createServer, type Server, type ServerResponse } from "node:http";
import { type Logger } from "pino";
import {
  describeSupportPolicy,
  supportsAction,
  type SupportPolicy,
} from "@wafflefinance/config";
import type { ResolverConfig } from "./config.js";
import type { Supervisor } from "./supervisor.js";
import type { ResolverLifecycle } from "./lifecycle.js";
import { buildSupportPolicy } from "./support.js";
import type { KeyRingSnapshot } from "./key-rotation.js";
import type { ResolverStatusMonitor } from "./registry-status.js";
import {
  ResolverTelemetryCollector,
  computeProgressAgeSeconds,
  globalStalenessMonitor,
} from "./telemetry.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ResolverHealthDeps {
  cfg: ResolverConfig;
  supervisor: Supervisor;
  lifecycle?: ResolverLifecycle;
  startedAt?: number;
  /**
   * The runtime's declared capabilities.  Defaults to the policy derived from
   * `cfg`, so callers that do not thread one through still get policy-backed
   * readiness rather than ad-hoc config sniffing.
   */
  policy?: SupportPolicy;
  /** Chains to report liveness for on GET /telemetry. Defaults to ["ethereum", "soroban"]. */
  telemetryChains?: string[];
  /**
   * Optional logger.  When provided, the telemetry collector emits a log line
   * on every resolver liveness state transition (connected/degraded/stale/inactive).
   */
  log?: Logger;
  /**
   * Signing key rings per chain (issue #1091).  Exposed on GET /keys as key
   * identifiers and rotation state only — never key material.
   */
  keyRings?: ReadonlyMap<string, { snapshot(): KeyRingSnapshot }>;
  /** Registry status monitor; when provided, readiness reflects on-chain standing. */
  registryMonitor?: Pick<ResolverStatusMonitor, "isReady" | "getStatusSnapshot">;
  /**
   * Per-chain, per-operation capability probes (issues #1298/#1299/#1302).
   * Each probe is a low-cost check (e.g. a single RPC ping or a read-only
   * eth_call) and is bounded by the timeout budget below.  Probes are optional:
   * when absent, health falls back to the policy-derived checks.
   */
  chainProbes?: ReadonlyMap<string, ChainOperationProbes>;
  /** Timeout budget for a single operation probe, in milliseconds. Defaults to 1500. */
  probeTimeoutMs?: number;
  /** True when the resolver is running in read-only safe mode (issue #1299). */
  safeMode?: boolean;
  /** True when the resolver is running in dry-run mode (issue #1302). */
  dryRun?: boolean;
}

/**
 * The operations the resolver performs against a chain client.  `required`
 * operations gate readiness for order processing; `optional` operations are
 * reported but never block readiness and never affect other chains.
 */
export type ChainOperation = "connectivity" | "read_orders" | "simulate_write" | "submit_tx";

export const REQUIRED_OPERATIONS: readonly ChainOperation[] = ["connectivity", "read_orders"];
export const OPTIONAL_OPERATIONS: readonly ChainOperation[] = ["simulate_write", "submit_tx"];

export interface OperationProbeResult {
  ok: boolean;
  detail?: string;
  latencyMs?: number;
}

/** A probe function per operation.  May be sync or async; always time-bounded. */
export type ChainOperationProbes = Partial<
  Record<ChainOperation, () => OperationProbeResult | Promise<OperationProbeResult>>
>;

export interface OperationStatus {
  operation: ChainOperation;
  required: boolean;
  ok: boolean;
  detail: string;
  latencyMs: number | null;
  timedOut: boolean;
}

export interface ChainHealthStatus {
  chain: string;
  /** Basic RPC reachability — distinct from readiness for required work. */
  connectivity: boolean;
  /** True when every *required* operation for this chain succeeded. */
  ready: boolean;
  /** True when the chain is configured/intended for this resolver. */
  configured: boolean;
  /** Optional capability failures scoped to this chain only. */
  optionalFailures: ChainOperation[];
  operations: OperationStatus[];
}

export interface ChainHealthReport {
  chains: ChainHealthStatus[];
  /** Chains whose required operations failed. */
  unreadyChains: string[];
  /** Optional failures, always scoped to their own chain. */
  optionalFailures: Array<{ chain: string; operation: ChainOperation }>;
  /** True when every configured chain is ready for required work. */
  ready: boolean;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Stable schema version emitted by resolver health, liveness, and readiness endpoints. */
export const HEALTH_SCHEMA_VERSION = 1;

function servicePayload(startedAt: number) {
  return {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    service: "wafflefinance-resolver",
    version: process.env.npm_package_version ?? "1.0.0",
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  };
}

/**
 * Build the per-dependency readiness checks.
 *
 * These are lightweight capability checks against the support policy (no live
 * RPC calls) so they complete in microseconds and never block a health probe.
 *
 * A chain is "ready" when the resolver can `claim` on it — the action that makes
 * a resolver useful.  This is the same underlying condition the previous
 * hand-rolled checks tested (HTLC address plus signing key), but the reported
 * detail now names the actual defect: the old code reported
 * `missing_htlc_escrow` even when the escrow was present and the *key* was the
 * missing piece.
 *
 * A chain is considered "intentionally absent" (not a readiness failure) when
 * no signing credentials are configured for it.  A chain with credentials but
 * a missing contract address is a misconfiguration and blocks readiness.
 */
function readinessChecks(deps: ResolverHealthDeps, policy: SupportPolicy) {
  const { supervisor, cfg } = deps;

  const ethClaim = supportsAction(policy, "ethereum", "claim");
  const sorobanClaim = supportsAction(policy, "stellar", "claim");

  // Determine whether each chain was intentionally configured (has a signing
  // key/secret).  A chain with credentials but a missing contract is a
  // misconfiguration.  A chain with no credentials at all was never enabled.
  const ethIntentional = Boolean(cfg.ethereum.resolverPrivateKey);
  const sorobanIntentional = Boolean(cfg.soroban.resolverSecret);

  // "supervisor" check: ok when it is actively running or idle (not yet
  // started).  Not-ok when it has stopped due to exhausted restarts or a fatal
  // error.  Stopping due to a signal is a deliberate action and is reported
  // as ok=true with detail="stopping" so orchestration systems don't
  // immediately restart the pod before teardown completes.
  // Use lifecycle if available, otherwise fall back to supervisor state
  const lifecycleState = deps.lifecycle?.state;
  const supervisorState = supervisor.state;
  const effectiveState = lifecycleState ?? supervisorState;

  const supervisorOk =
    effectiveState === "idle" ||
    effectiveState === "running" ||
    effectiveState === "restarting" ||
    effectiveState === "stopping" ||
    effectiveState === "stopped";

  const checks: Array<{ name: string; ok: boolean; detail: string; level?: string }> = [
    {
      name: "ethereum_config",
      ok: ethClaim.supported,
      detail: ethClaim.supported ? "configured" : ethClaim.reason,
      level: policy.chains.ethereum.level,
    },
    {
      name: "soroban_config",
      ok: sorobanClaim.supported,
      detail: sorobanClaim.supported ? "configured" : sorobanClaim.reason,
      level: policy.chains.stellar.level,
    },
    {
      name: "supervisor",
      ok: supervisorOk,
      detail: supervisorState,
    },
  ];

  // Registry status: not-ready when the resolver's own on-chain standing is
  // low_stake / slashed / unbonding / inactive, so orchestration stops routing
  // new work to it.  In-flight duties are unaffected (see order-eligibility.ts).
  if (deps.registryMonitor) {
    const ok = deps.registryMonitor.isReady();
    const states = deps.registryMonitor
      .getStatusSnapshot()
      .map((s) => `${s.chain}=${s.state}${s.stale ? "(stale)" : ""}`)
      .join(",");
    checks.push({ name: "registry_status", ok, detail: states || "not_tracked" });
  }

  return { checks, ethIntentional, sorobanIntentional };
}

const DEFAULT_PROBE_TIMEOUT_MS = 1500;

/**
 * Run a single operation probe with an explicit timeout budget.  A probe that
 * throws or exceeds the budget is reported as a failure for that operation
 * only — it never rejects and never affects other operations or chains.
 */
async function runProbe(
  operation: ChainOperation,
  probe: (() => OperationProbeResult | Promise<OperationProbeResult>) | undefined,
  timeoutMs: number,
): Promise<OperationStatus> {
  const required = REQUIRED_OPERATIONS.includes(operation);
  if (!probe) {
    return {
      operation,
      required,
      ok: false,
      detail: "not_configured",
      latencyMs: null,
      timedOut: false,
    };
  }

  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(probe),
      new Promise<OperationProbeResult>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, detail: "timeout" }),
          timeoutMs,
        );
      }),
    ]);
    const latencyMs = Date.now() - started;
    const timedOut = result.detail === "timeout";
    return {
      operation,
      required,
      ok: result.ok,
      detail: result.detail ?? (result.ok ? "ok" : "failed"),
      latencyMs: result.latencyMs ?? latencyMs,
      timedOut,
    };
  } catch {
    return {
      operation,
      required,
      ok: false,
      detail: "probe_failed",
      latencyMs: Date.now() - started,
      timedOut: false,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Evaluate per-chain, per-operation health (issue #1298).
 *
 * Readiness is derived *only* from required operations (`connectivity` and
 * `read_orders`).  Optional capabilities (`simulate_write`, `submit_tx`) are
 * reported for observability but never block readiness, and a failure on one
 * chain is scoped to that chain — it never marks unrelated chains unavailable.
 */
async function evaluateChainHealth(
  deps: ResolverHealthDeps,
  policy: SupportPolicy,
): Promise<ChainHealthReport> {
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const configuredChains: Array<{ chain: string; configured: boolean }> = [
    { chain: "ethereum", configured: Boolean(deps.cfg.ethereum.resolverPrivateKey) },
    { chain: "stellar", configured: Boolean(deps.cfg.soroban.resolverSecret) },
  ];

  const chains: ChainHealthStatus[] = [];
  for (const { chain, configured } of configuredChains) {
    const probes = deps.chainProbes?.get(chain);
    const operations: OperationStatus[] = [];
    for (const op of [...REQUIRED_OPERATIONS, ...OPTIONAL_OPERATIONS]) {
      operations.push(await runProbe(op, probes?.[op], timeoutMs));
    }

    const connectivity = operations.find((o) => o.operation === "connectivity")?.ok ?? false;
    const requiredOps = operations.filter((o) => o.required);
    // A chain that was never configured is not a readiness failure.
    const ready = !configured || requiredOps.every((o) => o.ok);
    const optionalFailures = operations
      .filter((o) => !o.required && !o.ok)
      .map((o) => o.operation);

    chains.push({
      chain,
      connectivity,
      ready,
      configured,
      optionalFailures,
      operations,
    });
  }

  const unreadyChains = chains.filter((c) => !c.ready).map((c) => c.chain);
  const optionalFailures = chains.flatMap((c) =>
    c.optionalFailures.map((operation) => ({ chain: c.chain, operation })),
  );

  // Policy-level readiness: a chain with no supported claim action and no
  // credentials is intentionally absent and does not block.
  const policyReady =
    (!configuredChains[0].configured || supportsAction(policy, "ethereum", "claim").supported) &&
    (!configuredChains[1].configured || supportsAction(policy, "stellar", "claim").supported);

  return {
    chains,
    unreadyChains,
    optionalFailures,
    ready: unreadyChains.length === 0 && policyReady,
  };
}

/** Mode labels included in health payloads (issues #1299/#1302). */
function modePayload(deps: ResolverHealthDeps) {
  const safeMode = Boolean(deps.safeMode);
  const dryRun = Boolean(deps.dryRun);
  return {
    mode: dryRun ? "dry_run" : safeMode ? "safe_mode" : "normal",
    safeMode,
    dryRun,
    // Observation-only semantics: in safe mode or dry-run the resolver keeps
    // observing order state but never submits settlement transactions.
    observationOnly: safeMode || dryRun,
    settlementEnabled: !safeMode && !dryRun,
  };
}

// ── Server factory ────────────────────────────────────────────────────────────

/**
 * Create an HTTP server exposing health endpoints:
 *
 * - `GET /healthz`        — liveness probe (always 200 while the process is alive).
 * - `GET /readyz`         — readiness probe (503 when a required dependency check fails).
 * - `GET /health`         — combined health payload with supervisor state and restart count.
 * - `GET /telemetry`      — resolver runtime telemetry (connected/degraded/stale/inactive).
 * - `GET /support`        — the runtime's declared support policy (chains, actions,
 *                           routes, and the routes it will refuse).
 * - `GET /listener-health`— per-chain listener health: missed-event batches, consecutive
 *                           failures, staleness seconds, and health state per chain.
 *                           Returns 503 when any chain is stale, degraded, or stopped.
 *                           See issue #769.
 */
export function createResolverHealthServer(deps: ResolverHealthDeps): Server {
  const startedAt = deps.startedAt ?? Date.now();
  const telemetryChains = deps.telemetryChains ?? ["ethereum", "soroban"];
  const telemetryCollector = new ResolverTelemetryCollector();
  const policy = deps.policy ?? buildSupportPolicy(deps.cfg);

  return createServer(async (req, res) => {
    if (req.method !== "GET") {
      json(res, 405, { error: "method_not_allowed" });
      return;
    }

    // ── /healthz — liveness ──────────────────────────────────────────────
    // Always 200 while the process is alive. A failing liveness probe causes
    // the orchestrator to kill and replace the pod — only use for truly
    // unrecoverable states (not transient restart loops).
    if (req.url === "/healthz") {
      json(res, 200, {
        status: "ok",
        ...servicePayload(startedAt),
      });
      return;
    }

    // ── /readyz — readiness ──────────────────────────────────────────────
    // Returns 503 when a required dependency is missing or misconfigured.
    // Orchestration systems stop routing traffic to the pod when this fails.
    //
    // A supervisor in "stopping" state returns 503 so new traffic is not
    // routed to a pod that is mid-teardown.
    if (req.url === "/readyz") {
      const { checks, ethIntentional, sorobanIntentional } = readinessChecks(deps, policy);
      const state = deps.supervisor.state;
      const chainHealth = await evaluateChainHealth(deps, policy);

      // Pods that are cleanly stopping should not receive new traffic.
      const isStoppingOrStopped =
        state === "stopping" || state === "stopped" || state === "failed";

      // The resolver is ready when all checks pass and the supervisor is
      // not shutting down.  A chain that was never intentionally configured
      // (no signing credential) is not a blocking failure — it's expected
      // to be absent in single-chain deployments.
      const allChecksOk = checks.every((c) => {
        if (!c.ok) {
          // Chain checks: only block when the chain was intentionally configured.
          if (c.name === "ethereum_config") return !ethIntentional;
          if (c.name === "soroban_config") return !sorobanIntentional;
        }
        return c.ok;
      });
      const ok = allChecksOk && !isStoppingOrStopped && chainHealth.ready;

      json(res, ok ? 200 : 503, {
        status: ok ? "ok" : "degraded",
        supervisorState: state,
        ...modePayload(deps),
        ...servicePayload(startedAt),
        checks,
        chainHealth,
      });
      return;
    }

    // ── /health — combined health ────────────────────────────────────────
    // Full health payload for dashboards and debugging.  Not used by
    // Kubernetes probes directly (too verbose for high-frequency polling).
    if (req.url === "/health") {
      const { checks } = readinessChecks(deps, policy);
      const lifecycleState = deps.lifecycle?.state;
      const supervisorState = deps.supervisor.state;
      const effectiveState = lifecycleState ?? supervisorState;
      const dependencyFailures = checks.filter((c) => !c.ok);
      const chainHealth = await evaluateChainHealth(deps, policy);

      const overallStatus =
        effectiveState === "failed"
          ? "unhealthy"
          : effectiveState === "stopping" || effectiveState === "stopped"
            ? "stopping"
            : dependencyFailures.length > 0 || !chainHealth.ready
              ? "degraded"
              : "healthy";

      json(res, effectiveState === "failed" ? 503 : 200, {
        status: overallStatus,
        lifecycleState: effectiveState,
        supervisorState: supervisorState,
        restarts: deps.supervisor.restarts,
        ...modePayload(deps),
        ...servicePayload(startedAt),
        checks,
        chainHealth,
      });
      return;
    }

    // ── /telemetry — resolver runtime telemetry ──────────────────────────
    // Reports whether the resolver is connected, degraded, stale, or
    // inactive so operators can distinguish "delayed" from "not doing its
    // job" without reading raw logs. See src/telemetry.ts.
    if (req.url === "/telemetry") {
      telemetryCollector
        .collect({ supervisor: deps.supervisor, chains: telemetryChains, log: deps.log })
        .then((snapshot) => {
          json(res, snapshot.state === "inactive" ? 503 : 200, {
            ...snapshot,
            ...servicePayload(startedAt),
          });
        })
        .catch(() => {
          json(res, 500, { error: "telemetry_collection_failed", detail: "telemetry_unavailable" });
        });
      return;
    }

    // ── /support — declared capabilities ─────────────────────────────────
    // Makes the support policy observable: which chains and actions this
    // process can use, which routes it will carry, and which chain pairs it
    // will refuse (with the reason).  Returns 503 when the runtime cannot
    // carry any route, so "started but useless" is externally visible.
    if (req.url === "/support") {
      const summary = describeSupportPolicy(policy);
      json(res, summary.actionable ? 200 : 503, {
        ...summary,
        ...servicePayload(startedAt),
      });
      return;
    }

    // ── /listener-health — per-chain missed-event and staleness detail ────
    // Provides a focused view of the per-chain listener health state for
    // operators who need more detail than /telemetry's coarse state.
    // Returns 200 when all listeners are healthy, 503 when any chain has a
    // non-healthy state (stale, degraded, or stopped).
    //
    // This endpoint is specifically designed to satisfy issue #769:
    // "Resolver missed-event behavior is visible from the monitoring interface,
    // and degraded states are not hidden behind generic health responses."
    if (req.url === "/listener-health") {
      const staleAfterSeconds = deps.cfg.soroban?.pollIntervalMs
        ? Math.max(300, (deps.cfg.soroban.pollIntervalMs / 1000) * 10)
        : 300;

      const chainData = globalStalenessMonitor.snapshotChainData();
      const nowSeconds = Math.floor(Date.now() / 1000);
      const ageFrom = (ts: number | null) => (ts === null ? null : Math.max(0, nowSeconds - ts));
      const isoOrNull = (ts: number | null) => (ts === null ? null : new Date(ts * 1000).toISOString());

      const chains = chainData.map((c) => {
        const staleness = c.lastHealthyTickSeconds !== null
          ? Math.max(0, nowSeconds - c.lastHealthyTickSeconds)
          : null;
        const isStale = staleness === null || staleness > staleAfterSeconds;
        const healthState =
          !c.isActive
            ? "stopped"
            : c.consecutiveFailures >= 3
              ? "degraded"
              : isStale
                ? "stale"
                : "healthy";

        return {
          chain:              c.chain,
          healthState,
          isActive:           c.isActive,
          staleness_seconds:  staleness,
          staleAfterSeconds,
          consecutiveFailures: c.consecutiveFailures,
          missedEventBatches: c.missedEventBatches,
          lastHealthyTickAt: c.lastHealthyTickSeconds !== null
            ? new Date(c.lastHealthyTickSeconds * 1000).toISOString()
            : null,
          // Progress age (issue #1093): idle vs stalled per chain listener.
          listener:                  c.listener,
          progressState:             globalStalenessMonitor.progressStateFor(c.chain, nowSeconds),
          progressAgeSeconds:        computeProgressAgeSeconds({
            secondsSinceLastPoll:  ageFrom(c.lastPollSuccessSeconds),
            secondsSinceLastEvent: ageFrom(c.lastProcessedEventSeconds),
            secondsSinceStart:     ageFrom(c.startedAtSeconds),
          }),
          progressStaleAfterSeconds: c.progressStaleAfterSeconds,
          lastPollSuccessAt:         isoOrNull(c.lastPollSuccessSeconds),
          lastProcessedEventAt:      isoOrNull(c.lastProcessedEventSeconds),
        };
      });

      const allHealthy = chains.every((c) => c.healthState === "healthy");
      const unhealthyChains = chains.filter((c) => c.healthState !== "healthy").map((c) => c.chain);
      const totalMissedBatches = chains.reduce((sum, c) => sum + c.missedEventBatches, 0);

      json(res, allHealthy ? 200 : 503, {
        status: allHealthy ? "healthy" : "degraded",
        allHealthy,
        unhealthyChains,
        totalMissedEventBatches: totalMissedBatches,
        chains,
        ...servicePayload(startedAt),
      });
      return;
    }

    // ── /keys — signing key identifiers and rotation state (issue #1091) ──
    if (req.url === "/keys") {
      const chains = [...(deps.keyRings?.values() ?? [])].map((r) => r.snapshot());
      json(res, 200, { chains, ...servicePayload(startedAt) });
      return;
    }

    json(res, 404, { error: "not_found" });
  });
}

/**
 * Create and immediately start listening the resolver health server.
 */
export function startResolverHealthServer(deps: ResolverHealthDeps, port: number): Server {
  const server = createResolverHealthServer(deps);
  server.listen(port);
  return server;
}
