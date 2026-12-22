import type { Logger } from "pino";
import type { Supervisor, SupervisorState } from "./supervisor.js";
import {
  listenerLastEventTimestampSeconds,
  listenerLastHealthyTimestampSeconds,
  listenerStalenessSeconds,
  listenerHealthState,
  listenerConsecutiveFailures,
  listenerHealthTransitionsTotal,
  missedEventsTotal,
  operationFailuresTotal,
  retryAttemptsTotal,
  activeOperations,
  resolverRuntimeStateInfo,
  listenerLastPollSuccessTimestampSeconds,
  listenerLastProcessedEventTimestampSeconds,
  listenerProgressAgeSeconds,
  listenerProgressStaleThresholdSeconds,
  listenerProgressState,
  onProgressScrape,
} from "./metrics.js";

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Coarse-grained resolver runtime telemetry state, distinct from
 * `SupervisorState`: the supervisor describes its own restart lifecycle,
 * while this describes whether the resolver is actually fulfilling its
 * role from an operator's point of view.
 *
 * ### State definitions and threshold criteria
 *
 * | State      | Criteria                                                                       |
 * |------------|--------------------------------------------------------------------------------|
 * | CONNECTED  | Supervisor is running, all monitored chains have emitted an event within       |
 * |            | `staleAfterSeconds` (default 300 s), and recent failures are below the         |
 * |            | `degradedFailureThreshold` (default 3).                                        |
 * | STALE      | Supervisor is running but one or more chains have not emitted an event for     |
 * |            | longer than `staleAfterSeconds`. Stale is checked before degraded because     |
 * |            | a quiet chain requires immediate attention to prevent missed settlements.      |
 * | DEGRADED   | Supervisor is running or actively restarting AND one of the following is true: |
 * |            | (a) supervisor is in `restarting` state; OR                                    |
 * |            | (b) `recentFailureCount >= degradedFailureThreshold`; OR                       |
 * |            | (c) `consecutiveRpcErrors >= consecutiveRpcErrorThreshold` (default 3).        |
 * | STALE      | Supervisor is running but one or more chains have not emitted an event for     |
 * |            | longer than `staleAfterSeconds`. Chain is considered stale before degraded     |
 * |            | because a quiet chain is a weaker operational signal than active failures.     |
 * | INACTIVE   | Supervisor is in `idle`, `stopping`, `stopped`, or `failed` state — the       |
 * |            | resolver is not performing any work at all.                                    |
 *
 * ### Precedence (strongest signal first)
 * INACTIVE > DEGRADED > STALE > CONNECTED
 *
 * INACTIVE is the clearest problem (the process isn't running). DEGRADED
 * (active failures/restarts) is stronger than STALE (just quiet) because a
 * chain can be genuinely quiet without any fault.
 */
export type ResolverTelemetryState = "connected" | "degraded" | "stale" | "inactive";

export const RESOLVER_TELEMETRY_STATES: readonly ResolverTelemetryState[] = [
  "connected",
  "degraded",
  "stale",
  "inactive",
];

/** Supervisor states that mean "not actually doing the resolver's job right now". */
const INACTIVE_SUPERVISOR_STATES: readonly SupervisorState[] = [
  "idle",
  "stopping",
  "stopped",
  "failed",
];

// ── Resolver operating mode (issues #1299, #1302) ─────────────────────────────

/**
 * The resolver's operating mode. Reported alongside observation health so
 * operators can tell a healthy read-only resolver from one that is settling.
 *
 * - `write`   — normal operation: reads, listeners and settlement submissions.
 * - `safe`    — read-only mode: listeners and observation continue, but every
 *               resolver-initiated on-chain write is refused.
 * - `dry-run` — decision simulation: candidate eligibility and route checks
 *               are evaluated and reported, but nothing is signed or broadcast.
 *
 * `safe` and `dry-run` are observation-only modes: health in these modes
 * describes observation health and must never imply that orders were settled.
 */
export type ResolverMode = "write" | "safe" | "dry-run";

export const RESOLVER_MODES: readonly ResolverMode[] = ["write", "safe", "dry-run"];

/** True when the mode permits resolver-initiated on-chain writes. */
export function modeAllowsWrites(mode: ResolverMode): boolean {
  return mode === "write";
}

/** True when the mode is observation-only (safe mode or dry-run). */
export function isObservationOnlyMode(mode: ResolverMode): boolean {
  return mode !== "write";
}

// ── Per-chain operation health (issue #1298) ──────────────────────────────────

/**
 * The operations a resolver must be able to perform on a chain.
 *
 * - `read`     — required: reading order state / events. A failure blocks
 *                order processing on that chain.
 * - `simulate` — required: simulating writes (estimate / call) before
 *                submitting. A failure blocks order processing on that chain.
 * - `write`    — optional: submitting transactions. A failure degrades the
 *                chain's write capability but does not by itself mark the
 *                chain unavailable for observation.
 */
export type ChainOperation = "read" | "simulate" | "write";

export const CHAIN_OPERATIONS: readonly ChainOperation[] = ["read", "simulate", "write"];

/** Operations whose failure blocks order processing on a chain. */
export const REQUIRED_CHAIN_OPERATIONS: readonly ChainOperation[] = ["read", "simulate"];

/** Operations that are optional for readiness. */
export const OPTIONAL_CHAIN_OPERATIONS: readonly ChainOperation[] = ["write"];

export type OperationHealthStatus = "ok" | "failed" | "unknown";

export const OPERATION_HEALTH_STATUSES: readonly OperationHealthStatus[] = [
  "ok",
  "failed",
  "unknown",
];

/**
 * Per-chain operation health state.
 *
 * - `ready`        — all required operations are `ok`; optional operations may
 *                    be `ok` or `failed` without changing readiness.
 * - `degraded`     — all required operations are `ok`, but at least one
 *                    optional operation has failed. Order processing can
 *                    continue; writes may not.
 * - `unavailable`  — at least one required operation has failed. Order
 *                    processing on this chain is blocked.
 * - `unknown`      — no operation check has reported yet.
 */
export type ChainOperationHealthState = "ready" | "degraded" | "unavailable" | "unknown";

export const CHAIN_OPERATION_HEALTH_STATES: readonly ChainOperationHealthState[] = [
  "ready",
  "degraded",
  "unavailable",
  "unknown",
];

export interface ChainOperationHealth {
  chain: string;
  /** Per-operation status. Missing operations are reported as `unknown`. */
  operations: Record<ChainOperation, OperationHealthStatus>;
  /** Aggregate readiness for required work on this chain. */
  state: ChainOperationHealthState;
  /** Required operations that are currently failing (blocks order processing). */
  blockingOperations: ChainOperation[];
  /** Optional operations that are currently failing (does not block readiness). */
  degradedOperations: ChainOperation[];
  /** Seconds since the last completed check, or null if never checked. */
  secondsSinceLastCheck: number | null;
  /** Timeout budget applied to each operation check, in seconds. */
  timeoutSeconds: number;
}

export interface ChainOperationHealthInput {
  chain: string;
  operations: Partial<Record<ChainOperation, OperationHealthStatus>>;
  lastCheckSeconds?: number | null;
  timeoutSeconds?: number;
}

/** Default per-operation check timeout budget, in seconds. */
export const DEFAULT_OPERATION_CHECK_TIMEOUT_SECONDS = 5;

/**
 * Pure classification of a chain's operation health.
 *
 * Precedence: unavailable > degraded > ready > unknown.
 * A failed required operation always makes the chain unavailable regardless
 * of optional operation status. A failed optional operation only degrades
 * the chain and never marks unrelated chains unavailable.
 */
export function classifyChainOperationHealth(
  input: ChainOperationHealthInput,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ChainOperationHealth {
  const operations: Record<ChainOperation, OperationHealthStatus> = {
    read: input.operations.read ?? "unknown",
    simulate: input.operations.simulate ?? "unknown",
    write: input.operations.write ?? "unknown",
  };

  const blockingOperations = REQUIRED_CHAIN_OPERATIONS.filter(
    (op) => operations[op] === "failed",
  );
  const degradedOperations = OPTIONAL_CHAIN_OPERATIONS.filter(
    (op) => operations[op] === "failed",
  );

  let state: ChainOperationHealthState;
  if (blockingOperations.length > 0) {
    state = "unavailable";
  } else if (degradedOperations.length > 0) {
    state = "degraded";
  } else if (REQUIRED_CHAIN_OPERATIONS.every((op) => operations[op] === "ok")) {
    state = "ready";
  } else {
    state = "unknown";
  }

  const secondsSinceLastCheck =
    input.lastCheckSeconds === null || input.lastCheckSeconds === undefined
      ? null
      : Math.max(0, nowSeconds - input.lastCheckSeconds);

  return {
    chain: input.chain,
    operations,
    state,
    blockingOperations,
    degradedOperations,
    secondsSinceLastCheck,
    timeoutSeconds: input.timeoutSeconds ?? DEFAULT_OPERATION_CHECK_TIMEOUT_SECONDS,
  };
}

// ── Listener health state type (issue #769) ───────────────────────────────────

/**
 * Per-chain listener health state, distinct from the coarse telemetry state.
 *
 * - `healthy`  — listener is running and produced a successful tick within staleAfterSeconds.
 * - `stale`    — listener is running but hasn't produced a healthy tick recently.
 * - `degraded` — listener is running but has accumulated consecutive failures or missed events.
 * - `stopped`  — listener is not running (activeListeners gauge = 0).
 */
export type ListenerHealthState = "healthy" | "stale" | "degraded" | "stopped";

export const LISTENER_HEALTH_STATES: readonly ListenerHealthState[] = [
  "healthy",
  "stale",
  "degraded",
  "stopped",
];

// ── Listener progress state (issue #1093) ─────────────────────────────────────

/**
 * Per-chain progress state. Separates a healthy quiet chain from a listener
 * that is connected but no longer advancing.
 *
 * - `active`   — an event was processed within the progress threshold.
 * - `idle`     — polls keep succeeding within the threshold, but no recent
 *                events. The chain is quiet; nothing is wrong.
 * - `stale`    — no successful poll and no processed event within the
 *                threshold. The listener has stopped advancing.
 * - `degraded` — the listener is stopped, or consecutive poll failures have
 *                reached the failure threshold.
 *
 * Precedence: degraded > stale > active > idle.
 */
export type ListenerProgressState = "active" | "idle" | "stale" | "degraded";

export const LISTENER_PROGRESS_STATES: readonly ListenerProgressState[] = [
  "active",
  "idle",
  "stale",
  "degraded",
];

/**
 * How a listener observes its chain. Used as the stable `listener` metric
 * label. Poll listeners emit a heartbeat on every successful poll, so idle
 * and stale can be told apart; subscription listeners only advance when an
 * event arrives, so they need a longer threshold.
 */
export type ListenerKind = "poll" | "subscription";

export const DEFAULT_LISTENER_KINDS: Readonly<Record<string, ListenerKind>> = {
  ethereum: "subscription",
  soroban: "poll",
  solana: "poll",
};

/**
 * Default progress-age thresholds.
 *
 * - poll (300 s): Soroban and Solana poll every few seconds, so 300 s is
 *   many missed polls in a row. That is long enough to ride out a brief RPC
 *   blip and short enough to catch a stall well before HTLC timelocks
 *   (hours) are at risk.
 * - subscription (1800 s): an event subscription has no heartbeat, so a quiet
 *   contract looks the same as a dead subscription. The longer window keeps
 *   ordinary quiet periods from paging; tune it per deployment from observed
 *   event rates.
 */
export const DEFAULT_PROGRESS_STALE_AFTER_SECONDS: Readonly<Record<ListenerKind, number>> = {
  poll: 300,
  subscription: 1800,
};

/** Consecutive poll failures at or above this mark a listener degraded. */
export const DEFAULT_DEGRADED_CONSECUTIVE_FAILURES = 3;

export interface ListenerProgressInput {
  isActive: boolean;
  consecutiveFailures: number;
  secondsSinceLastPoll: number | null;
  secondsSinceLastEvent: number | null;
  /** Seconds since the listener started; used as the age before any progress. */
  secondsSinceStart: number | null;
  staleAfterSeconds: number;
  degradedConsecutiveFailureThreshold?: number;
}

/**
 * Seconds since the most recent progress (successful poll or processed
 * event). Before any progress, falls back to time since start so a listener
 * that never completes a poll still ages. null when nothing is known.
 */
export function computeProgressAgeSeconds(
  input: Pick<ListenerProgressInput, "secondsSinceLastPoll" | "secondsSinceLastEvent" | "secondsSinceStart">,
): number | null {
  const candidates = [input.secondsSinceLastPoll, input.secondsSinceLastEvent].filter(
    (v): v is number => v !== null,
  );
  if (candidates.length > 0) return Math.min(...candidates);
  return input.secondsSinceStart;
}

/** Pure classification of a listener's progress state. */
export function classifyListenerProgress(input: ListenerProgressInput): ListenerProgressState {
  const threshold =
    input.degradedConsecutiveFailureThreshold ?? DEFAULT_DEGRADED_CONSECUTIVE_FAILURES;

  if (!input.isActive) return "degraded";
  if (input.consecutiveFailures >= threshold) return "degraded";

  const age = computeProgressAgeSeconds(input);
  if (age === null || age > input.staleAfterSeconds) return "stale";

  if (input.secondsSinceLastEvent !== null && input.secondsSinceLastEvent <= input.staleAfterSeconds) {
    return "active";
  }
  return "idle";
}

/**
 * Read per-chain threshold overrides from the environment:
 * `RESOLVER_PROGRESS_STALE_AFTER_SECONDS_<CHAIN>` (e.g. `..._ETHEREUM=900`).
 * Values that are not positive integers are ignored; the effective threshold
 * is always visible on `resolver_listener_progress_stale_threshold_seconds`.
 */
export function progressThresholdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, number> {
  const prefix = "RESOLVER_PROGRESS_STALE_AFTER_SECONDS_";
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith(prefix) || raw === undefined) continue;
    const chain = key.slice(prefix.length).toLowerCase();
    if (!/^\d+$/.test(raw.trim())) continue;
    const seconds = Number(raw.trim());
    if (chain && seconds > 0) out[chain] = seconds;
  }
  return out;
}

// ── ChainTelemetry (extended for issue #769) ──────────────────────────────────

export interface ChainTelemetry {
  chain: string;
  /** Seconds since the last observed event on this chain, or null if none yet. */
  secondsSinceLastEvent: number | null;
  /** True when the chain has reported an event within the staleness window. */
  live: boolean;
  /** Seconds since the last healthy poll tick (not just any event). null if never healthy. */
  secondsSinceLastHealthyTick: number | null;
  /** Coarse per-chain health state. */
  healthState: ListenerHealthState;
  /** Number of consecutive poll failures since the last successful tick. */
  consecutiveFailures: number;
  /** Total missed event batches since process start. */
  missedEventBatches: number;
  // Progress-age fields (issue #1093)
  /** How the listener observes the chain (stable metric label). */
  listener: ListenerKind;
  /** Progress state: active, idle, stale or degraded. */
  progressState: ListenerProgressState;
  /** Seconds since the last successful poll or processed event (or since start). */
  progressAgeSeconds: number | null;
  /** Threshold after which progressState becomes stale. */
  progressStaleAfterSeconds: number;
  /** Seconds since the last successful poll; null for subscription listeners or before the first poll. */
  secondsSinceLastPoll: number | null;
  /** Seconds since the last event handed to handlers; null if none yet. */
  secondsSinceLastProcessedEvent: number | null;
  // Operation health (issue #1298)
  /** Per-operation health for this chain. */
  operationHealth: ChainOperationHealth;
}

export interface ChainHealthData {
  chain: string;
  lastHealthyTickSeconds: number | null;
  consecutiveFailures: number;
  missedEventBatches: number;
  isActive: boolean;
  // Progress-age inputs (issue #1093). Optional so older callers keep working.
  listener?: ListenerKind;
  lastPollSuccessSeconds?: number | null;
  lastProcessedEventSeconds?: number | null;
  startedAtSeconds?: number | null;
  progressStaleAfterSeconds?: number;
}

export interface ResolverTelemetrySnapshot {
  state: ResolverTelemetryState;
  /** Short human-readable explanation of why `state` was chosen. */
  reason: string;
  supervisorState: SupervisorState;
  restarts: number;
  commandQueueDepth: number;
  recentFailureCount: number;
  recentRetryCount: number;
  consecutiveRpcErrors: number;
  chains: ChainTelemetry[];
  /** Total missed event batches across all chains since process start. */
  totalMissedEventBatches: number;
  /** Chains with health state != healthy (for quick at-a-glance alerting). */
  unhealthyChains: string[];
  /** Chains whose progress state is stale or degraded (not advancing). */
  stalledChains: string[];
  // Operation health (issue #1298)
  /** Per-chain operation health, keyed by chain. */
  operationHealth: ChainOperationHealth[];
  /** Chains whose required operations are failing (order processing blocked). */
  unavailableChains: string[];
  /** Chains whose optional operations are failing (readiness unaffected). */
  degradedOperationChains: string[];
  // Operating mode (issues #1299, #1302)
  /** Current resolver operating mode. */
  mode: ResolverMode;
  /** True when the resolver cannot submit on-chain writes in this mode. */
  observationOnly: boolean;
  /** True when the resolver is permitted to submit on-chain writes. */
  writesEnabled: boolean;
  /**
   * True when the reported health describes observation only and must not be
   * read as evidence that orders were settled.
   */
  settlementDisabled: boolean;
}

export interface ComputeTelemetryInput {
  supervisorState: SupervisorState;
  restarts: number;
  nowSeconds: number;
  chainLastEventSeconds: Array<{ chain: string; lastEventSeconds: number | null }>;
  /** A chain is considered stale once this many seconds pass with no event. */
  staleAfterSeconds: number;
  /** Failures observed since the last telemetry collection. */
  recentFailureCount: number;
  /** Retry attempts observed since the last telemetry collection. */
  recentRetryCount: number;
  commandQueueDepth: number;
  /** recentFailureCount at or above this trips "degraded". Default: 3. */
  degradedFailureThreshold: number;
  /**
   * Consecutive RPC errors at or above this trips "degraded". Default: 3.
   * Set to 0 to disable this check.
   */
  consecutiveRpcErrors?: number;
  /** consecutiveRpcErrors at or above this trips "degraded". Default: 3. */
  consecutiveRpcErrorThreshold?: number;
  // Extended inputs for issue #769 per-chain health (+ #1093 progress age)
  chainHealthData?: ChainHealthData[];
  // Operation health inputs (issue #1298)
  chainOperationHealth?: ChainOperationHealthInput[];
  // Operating mode (issues #1299, #1302)
  mode?: ResolverMode;
}

// ── Per-chain health state computation ───────────────────────────────────────

/**
 * Derive the per-chain listener health state from available data.
 *
 * Precedence: stopped > degraded > stale > healthy.
 * A stopped listener is always the strongest signal regardless of other data.
 */
function computeChainHealthState(opts: {
  isActive: boolean;
  secondsSinceLastHealthyTick: number | null;
  consecutiveFailures: number;
  staleAfterSeconds: number;
  degradedConsecutiveFailureThreshold?: number;
}): ListenerHealthState {
  const { isActive, secondsSinceLastHealthyTick, consecutiveFailures, staleAfterSeconds } = opts;
  const degradedThreshold = opts.degradedConsecutiveFailureThreshold ?? 3;

  if (!isActive) return "stopped";

  if (consecutiveFailures >= degradedThreshold) return "degraded";

  if (secondsSinceLastHealthyTick === null || secondsSinceLastHealthyTick > staleAfterSeconds) {
    return "stale";
  }

  return "healthy";
}

// ── Pure computation ──────────────────────────────────────────────────────────

/**
 * Derive a single telemetry snapshot from already-gathered inputs. Kept pure
 * (no clock reads, no metrics registry access) so state-transition logic can
 * be tested deterministically.
 *
 * ### Precedence when multiple conditions hold:
 * inactive > stale > degraded > connected
 *
 * A resolver that isn't running at all (INACTIVE) is the strongest signal.
 * A chain that has gone quiet (STALE) is checked before active errors (DEGRADED)
 * because a stale chain may prevent settlements even if the supervisor is active.
 * A resolver with no recent events but no active errors is STALE.
 * Everything healthy is CONNECTED.
 *
 * Operation health (issue #1298) is reported per chain and is independent of
 * the coarse state: a failed optional capability (e.g. write) degrades that
 * chain's operation health without marking unrelated chains unavailable.
 * In `safe` and `dry-run` modes the snapshot describes observation health
 * only and never implies that settlement occurred.
 */
export function computeResolverTelemetry(input: ComputeTelemetryInput): ResolverTelemetrySnapshot {
  const {
    supervisorState,
    restarts,
    nowSeconds,
    chainLastEventSeconds,
    staleAfterSeconds,
    recentFailureCount,
    recentRetryCount,
    commandQueueDepth,
    degradedFailureThreshold,
    chainHealthData = [],
    chainOperationHealth = [],
  } = input;

  const mode: ResolverMode = input.mode ?? "write";
  const writesEnabled = modeAllowsWrites(mode);
  const observationOnly = isObservationOnlyMode(mode);

  const consecutiveRpcErrors = input.consecutiveRpcErrors ?? 0;
  const consecutiveRpcErrorThreshold = input.consecutiveRpcErrorThreshold ?? 3;

  // Build a lookup map for the extended health data.
  const healthMap = new Map(chainHealthData.map((d) => [d.chain, d]));

  // Build a lookup map for operation health inputs.
  const operationInputMap = new Map(chainOperationHealth.map((d) => [d.chain, d]));

  const chains: ChainTelemetry[] = chainLastEventSeconds.map(({ chain, lastEventSeconds }) => {
    const health = healthMap.get(chain);

    const secondsSinceLastEvent =
      lastEventSeconds === null ? null : Math.max(0, nowSeconds - lastEventSeconds);

    const lastHealthyTickSeconds = health?.lastHealthyTickSeconds ?? null;
    const secondsSinceLastHealthyTick =
      lastHealthyTickSeconds === null ? null : Math.max(0, nowSeconds - lastHealthyTickSeconds);

    const consecutiveFailures = health?.consecutiveFailures ?? 0;
    const missedEventBatches = health?.missedEventBatches ?? 0;
    const isActive = health?.isActive ?? true; // assume active if no data

    const healthState = computeChainHealthState({
      isActive,
      secondsSinceLastHealthyTick,
      consecutiveFailures,
      staleAfterSeconds,
    });

    // ── Progress age (issue #1093) ─────────────────────────────────────────
    const listener = health?.listener ?? DEFAULT_LISTENER_KINDS[chain] ?? "poll";
    const progressStaleAfterSeconds =
      health?.progressStaleAfterSeconds ?? DEFAULT_PROGRESS_STALE_AFTER_SECONDS[listener];
    const ageFrom = (ts: number | null | undefined) =>
      ts === null || ts === undefined ? null : Math.max(0, nowSeconds - ts);
    const secondsSinceLastPoll = ageFrom(health?.lastPollSuccessSeconds);
    // Fall back to the event-timestamp metric when the monitor has no event record.
    const secondsSinceLastProcessedEvent =
      ageFrom(health?.lastProcessedEventSeconds) ?? secondsSinceLastEvent;
    const progressInput = {
      isActive,
      consecutiveFailures,
      secondsSinceLastPoll,
      secondsSinceLastEvent: secondsSinceLastProcessedEvent,
      secondsSinceStart: ageFrom(health?.startedAtSeconds),
      staleAfterSeconds: progressStaleAfterSeconds,
    };
    const progressState = classifyListenerProgress(progressInput);
    const progressAgeSeconds = computeProgressAgeSeconds(progressInput);

    // A chain is live when it has a recent event. When the monitor reports
    // poll progress for the chain, a quiet chain whose polls keep succeeding
    // (idle) also counts as live, so quiet periods no longer read as stale.
    const hasPollProgress =
      health?.lastPollSuccessSeconds !== null && health?.lastPollSuccessSeconds !== undefined;
    const eventLive = secondsSinceLastEvent !== null && secondsSinceLastEvent <= staleAfterSeconds;
    const live = eventLive || (hasPollProgress && progressState === "idle");

    // ── Operation health (issue #1298) ─────────────────────────────────────
    const opInput = operationInputMap.get(chain);
    const operationHealth = classifyChainOperationHealth(
      {
        chain,
        operations: opInput?.operations ?? {},
        lastCheckSeconds: opInput?.lastCheckSeconds ?? null,
        timeoutSeconds: opInput?.timeoutSeconds,
      },
      nowSeconds,
    );

    return {
      chain,
      secondsSinceLastEvent,
      live,
      secondsSinceLastHealthyTick,
      healthState,
      consecutiveFailures,
      missedEventBatches,
      listener,
      progressState,
      progressAgeSeconds,
      progressStaleAfterSeconds,
      secondsSinceLastPoll,
      secondsSinceLastProcessedEvent,
      operationHealth,
    };
  });

  const totalMissedEventBatches = chains.reduce((sum, c) => sum + c.missedEventBatches, 0);
  const unhealthyChains = chains.filter((c) => c.healthState !== "healthy").map((c) => c.chain);
  const stalledChains = chains
    .filter((c) => c.progressState === "stale" || c.progressState === "degraded")
    .map((c) => c.chain);

  const operationHealth = chains.map((c) => c.operationHealth);
  const unavailableChains = operationHealth
    .filter((o) => o.state === "unavailable")
    .map((o) => o.chain);
  const degradedOperationChains = operationHealth
    .filter((o) => o.state === "degraded")
    .map((o) => o.chain);

  const base = {
    supervisorState,
    restarts,
    commandQueueDepth,
    recentFailureCount,
    recentRetryCount,
    consecutiveRpcErrors,
    chains,
    totalMissedEventBatches,
    unhealthyChains,
    stalledChains,
    operationHealth,
    unavailableChains,
    degradedOperationChains,
    mode,
    observationOnly,
    writesEnabled,
    settlementDisabled: observationOnly,
  };

  // ── INACTIVE: supervisor is not running ───────────────────────────────────
  if (INACTIVE_SUPERVISOR_STATES.includes(supervisorState)) {
    return {
      ...base,
      state: "inactive",
      reason: `supervisor is ${supervisorState}`,
    };
  }

  // ── STALE: chain(s) have gone quiet ───────────────────────────────────────
  // Check stale before degraded: a chain that has gone quiet is a stronger
  // operational signal than active-but-restarting — operators must act on
  // stale chains to prevent missed settlements.
  const staleChains = chains.filter((c) => !c.live);
  if (staleChains.length > 0) {
    const details = staleChains.map((c) =>
      c.secondsSinceLastEvent !== null
        ? `${c.chain} (${c.secondsSinceLastEvent}s ago, threshold ${staleAfterSeconds}s)`
        : `${c.chain} (no events yet)`
    );
    return {
      ...base,
      state: "stale",
      reason: `no recent events from: ${details.join("; ")}`,
    };
  }

  // ── DEGRADED: active failures or consecutive RPC errors ───────────────────
  if (supervisorState === "restarting") {
    return {
      ...base,
      state: "degraded",
      reason: `supervisor is restarting (restart ${restarts})`,
    };
  }

  if (recentFailureCount >= degradedFailureThreshold) {
    return {
      ...base,
      state: "degraded",
      reason: `elevated failure count since last check (${recentFailureCount} >= threshold ${degradedFailureThreshold})`,
    };
  }

  if (consecutiveRpcErrors >= consecutiveRpcErrorThreshold) {
    return {
      ...base,
      state: "degraded",
      reason: `consecutive RPC errors (${consecutiveRpcErrors} >= threshold ${consecutiveRpcErrorThreshold})`,
    };
  }

  // Check per-chain degraded / stale states even when the coarse event-based
  // check passes — a chain can have missed event batches without the staleness
  // window having expired yet.
  const degradedChains = chains.filter(
    (c) => c.healthState === "degraded" || c.missedEventBatches > 0,
  );
  if (degradedChains.length > 0) {
    return {
      ...base,
      state: "degraded",
      reason: `chain health issues on: ${degradedChains.map((c) => c.chain).join(", ")}`,
    };
  }

  // Required operation failures block order processing on the affected chain.
  // Optional capability failures (e.g. write) are reported per chain but do
  // not mark the resolver degraded or unrelated chains unavailable.
  if (unavailableChains.length > 0) {
    return {
      ...base,
      state: "degraded",
      reason: `required operations failing on: ${unavailableChains.join(", ")}`,
    };
  }

  const modeNote = observationOnly
    ? ` (${mode} mode: observation only, no settlement)`
    : "";
  return {
    ...base,
    state: "connected",
    reason: `all chains live, no elevated failures${modeNote}`,
  };
}

// ── StalenessMonitor (issue #769) ─────────────────────────────────────────────

/**
 * Per-chain staleness and health tracking.
 *
 * Updated by listener callbacks via `recordHealthyTick()` and
 * `recordFailure()`. The telemetry collector reads from this monitor to
 * populate the extended chain health fields in the snapshot.
 *
 * Thread-safety: Node.js is single-threaded; no locking is needed.
 */
export interface StalenessMonitorOptions {
  /** Per-chain progress-age threshold overrides, in seconds. */
  progressStaleAfterSeconds?: Record<string, number>;
  /** Per-chain listener kind overrides. */
  listenerKinds?: Record<string, ListenerKind>;
}

export class StalenessMonitor {
  private readonly lastHealthyTick = new Map<string, number>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly missedBatches = new Map<string, number>();
  private readonly activeState = new Map<string, boolean>();
  private readonly prevHealthState = new Map<string, ListenerHealthState>();
  // Progress tracking (issue #1093)
  private readonly lastPollSuccess = new Map<string, number>();
  private readonly lastProcessedEvent = new Map<string, number>();
  private readonly startedAt = new Map<string, number>();
  private readonly listenerKinds = new Map<string, ListenerKind>();
  private readonly progressThresholds = new Map<string, number>();
  // Operation health tracking (issue #1298)
  private readonly operationStatus = new Map<string, Partial<Record<ChainOperation, OperationHealthStatus>>>();
  private readonly operationLastCheck = new Map<string, number>();
  private readonly operationTimeouts = new Map<string, number>();

  constructor(opts: StalenessMonitorOptions = {}) {
    for (const [chain, seconds] of Object.entries(opts.progressStaleAfterSeconds ?? {})) {
      this.progressThresholds.set(chain, seconds);
    }
    for (const [chain, kind] of Object.entries(opts.listenerKinds ?? {})) {
      this.listenerKinds.set(chain, kind);
    }
  }

  /** The listener kind used as the `listener` label for `chain`. */
  listenerKindFor(chain: string): ListenerKind {
    return this.listenerKinds.get(chain) ?? DEFAULT_LISTENER_KINDS[chain] ?? "poll";
  }

  /** The effective progress-age threshold for `chain`, in seconds. */
  progressThresholdFor(chain: string): number {
    return (
      this.progressThresholds.get(chain) ??
      DEFAULT_PROGRESS_STALE_AFTER_SECONDS[this.listenerKindFor(chain)]
    );
  }

  /** Override the progress-age threshold for `chain`. */
  setProgressThreshold(chain: string, seconds: number): void {
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new RangeError(`progress threshold for ${chain} must be a positive number, got ${seconds}`);
    }
    this.progressThresholds.set(chain, seconds);
    this._publishProgress(chain);
  }

  /**
   * Record the outcome of an operation health check for `chain` (issue #1298).
   * Updates the per-operation status and the last-check timestamp.
   */
  recordOperationHealth(
    chain: string,
    operation: ChainOperation,
    status: OperationHealthStatus,
    timeoutSeconds?: number,
  ): void {
    const current = this.operationStatus.get(chain) ?? {};
    current[operation] = status;
    this.operationStatus.set(chain, current);
    this.operationLastCheck.set(chain, Math.floor(Date.now() / 1000));
    if (timeoutSeconds !== undefined) {
      this.operationTimeouts.set(chain, timeoutSeconds);
    }
  }

  /**
   * Snapshot the current per-chain operation health inputs for use by the
   * telemetry collector.
   */
  snapshotOperationHealth(): ChainOperationHealthInput[] {
    return Array.from(this.operationStatus.keys()).map((chain) => ({
      chain,
      operations: { ...(this.operationStatus.get(chain) ?? {}) },
      lastCheckSeconds: this.operationLastCheck.get(chain) ?? null,
      timeoutSeconds: this.operationTimeouts.get(chain),
    }));
  }

  /**
   * Record a healthy tick for `chain`: a successful poll (`source="poll"`, the
   * default) or a live event (`source="event"`). Resets the consecutive-failure
   * counter, updates the healthy-tick timestamp and the matching progress
   * timestamp, and publishes updated Prometheus metrics.
   */
  recordHealthyTick(chain: string, source: "poll" | "event" = "poll"): void {
    const nowSeconds = Math.floor(Date.now() / 1000);
    this.lastHealthyTick.set(chain, nowSeconds);
    this.consecutiveFailures.set(chain, 0);
    this.activeState.set(chain, true);

    listenerLastHealthyTimestampSeconds.set({ chain }, nowSeconds);
    listenerStalenessSeconds.set({ chain }, 0);
    listenerConsecutiveFailures.set({ chain },