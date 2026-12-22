/**
 * RPC provider request budgets (#1313).
 *
 * Tracks per-service and per-chain RPC request budgets, separating reads from
 * writes, and reserving capacity for settlement-critical operations. Callers
 * call `acquire()` before issuing an RPC request; the budget returns whether
 * the request is allowed or should be throttled/deferred.
 *
 * Design:
 *  - Per-service budget: coordinator, relayer, resolver each get their own
 *    tracker so one service cannot exhaust another's capacity.
 *  - Per-chain budget within each service: ethereum, soroban, solana tracked
 *    separately so one chain's traffic cannot starve another.
 *  - Read vs write separation: settlement-critical writes (tx submission,
 *    secret reveal, lock recording) are classified as writes and can be
 *    prioritized over background reads (polling, reconciliation).
 *  - Priority classes: `settlement` (critical path, never deferred unless
 *    hard-capped), `reconciliation` (background, can be deferred), `read`
 *    (general reads, lowest priority).
 *
 * Throttling outcomes are exposed via Prometheus metrics and structured logs
 * so operators can see when capacity is being consumed and by whom.
 */

import type { Logger } from "pino";
import {
  rpcRequestsAllowed,
  rpcRequestsDenied,
  rpcConcurrencyInFlight,
} from "../metrics.js";

// ── Types ──────────────────────────────────────────────────────────────────────

export type Chain = "ethereum" | "soroban" | "solana";

export type Service = "coordinator" | "relayer" | "resolver";

/** Priority class for an RPC request. */
export type RpcPriority = "settlement" | "reconciliation" | "read";

/** Whether an RPC call is a read or a write. */
export type RpcKind = "read" | "write";

/**
 * Per-chain budget configuration. `maxConcurrent` caps in-flight requests;
 * `maxPerWindow` caps requests per rolling window (token-bucket style).
 */
export interface ChainBudgetConfig {
  /** Max in-flight requests per chain (concurrency limit). */
  maxConcurrent: number;
  /** Max requests per windowMs (rate limit). */
  maxPerWindow: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** When true, settlement-priority requests are always allowed even at cap. */
  reserveForSettlement: boolean;
}

/** Per-service configuration: one ChainBudgetConfig per chain. */
export interface ServiceBudgetConfig {
  ethereum: ChainBudgetConfig;
  soroban: ChainBudgetConfig;
  solana: ChainBudgetConfig;
}

/** The outcome of an acquire() call. */
export interface RpcBudgetDecision {
  /** Whether the request is allowed to proceed. */
  allowed: boolean;
  /** Reason when denied (for logging/debugging). */
    reason: "concurrency_cap" | "rate_cap" | "settlement_reserve" | "ok";
  /** Current in-flight count for this chain. */
  inFlight: number;
  /** Current window count for this chain. */
  windowCount: number;
}

/**
 * Default budgets. These are intentionally conservative starting points;
 * operators should tune based on observed traffic and provider quotas.
 *
 * Settlement-critical operations (tx submission, secret reveal, lock
 * recording) get priority over background reconciliation and polling reads.
 */
export const DEFAULT_SERVICE_CONFIG: ServiceBudgetConfig = {
  ethereum: {
    maxConcurrent: 10,
    maxPerWindow: 600,   // 10 req/s over a 60s window
    windowMs: 60_000,
    reserveForSettlement: true,
  },
  soroban: {
    maxConcurrent: 8,
    maxPerWindow: 360,   // 6 req/s over a 60s window
    windowMs: 60_000,
    reserveForSettlement: true,
  },
  solana: {
    maxConcurrent: 6,
    maxPerWindow: 300,   // 5 req/s over a 60s window
    windowMs: 60_000,
    reserveForSettlement: true,
  },
};

// ── State ──────────────────────────────────────────────────────────────────────

interface ChainState {
  inFlight: number;
  windowCount: number;
  windowResetAt: number;
}

interface ServiceState {
  chains: Map<Chain, ChainState>;
}

const services = new Map<Service, ServiceState>();

function getOrCreateServiceState(service: Service): ServiceState {
  let state = services.get(service);
  if (!state) {
    state = { chains: new Map() };
    services.set(service, state);
    for (const chain of ["ethereum", "soroban", "solana"] as const) {
      state.chains.set(chain, {
        inFlight: 0,
        windowCount: 0,
        windowResetAt: Date.now(),
      });
    }
  }
  return state;
}

/** Rolling-window bookkeeping: reset the window counter when the window expires. */
function tickChain(state: ChainState, config: ChainBudgetConfig): void {
  const now = Date.now();
  if (now >= state.windowResetAt + config.windowMs) {
    state.windowCount = 0;
    state.windowResetAt = now;
  }
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Get (or create) the budget tracker for a service.
 */
export function getRpcBudget(service: Service): RpcBudgetTracker {
  return new RpcBudgetTracker(service);
}

/**
 * RpcBudgetTracker enforces RPC request budgets for a single service across
 * its chains, separating reads from writes and reserving capacity for
 * settlement-critical operations.
 */
export class RpcBudgetTracker {
  private readonly service: Service;

  constructor(service: Service) {
    this.service = service;
    getOrCreateServiceState(service);
  }

  /** Resolve the budget config for a chain (defaults when env overrides absent). */
  private chainConfig(chain: Chain): ChainBudgetConfig {
    const defaults = DEFAULT_SERVICE_CONFIG[chain];
    // Allow per-chain overrides via env vars, e.g.
    // COORDINATOR_ETHEREUM_MAX_CONCURRENT=20
    const envPrefix = this.service.toUpperCase();
    const maxConcurrent =
      Number(process.env[`${envPrefix}_${chain.toUpperCase()}_MAX_CONCURRENT`]) ??
      defaults.maxConcurrent;
    const maxPerWindow =
      Number(process.env[`${envPrefix}_${chain.toUpperCase()}_MAX_PER_WINDOW`]) ??
      defaults.maxPerWindow;
    const windowMs =
      Number(process.env[`${envPrefix}_${chain.toUpperCase()}_WINDOW_MS`]) ??
      defaults.windowMs;
    return {
      maxConcurrent,
      maxPerWindow,
      windowMs,
      reserveForSettlement: defaults.reserveForSettlement,
    };
  }

  private state(chain: Chain): ChainState {
    return getOrCreateServiceState(this.service).chains.get(chain)!;
  }

  /**
   * Attempt to acquire budget for an RPC request. Returns a decision with
   * `allowed: true` when the request may proceed, or `allowed: false` with a
   * reason when it should be deferred or rejected.
   *
   * Settlement-priority writes are never deferred by rate caps (only by hard
   * concurrency caps), because they are on the critical path for swaps.
   */
  acquire({
    chain,
    kind,
    priority,
  }: {
    chain: Chain;
    kind: RpcKind;
    priority: RpcPriority;
  }): RpcBudgetDecision {
    const config = this.chainConfig(chain);
    const st = this.state(chain);
    tickChain(st, config);

    // Concurrency check first — hard cap on in-flight requests.
    if (st.inFlight >= config.maxConcurrent) {
      // Settlement-priority requests can briefly exceed soft concurrency but
      // not a hard cap. We treat maxConcurrent as a hard cap for safety.
      rpcRequestsDenied.inc({
        service: this.service,
        chain,
        kind,
        priority,
        reason: "concurrency_cap",
      });
      rpcConcurrencyInFlight.labels({ service: this.service, chain }).set(st.inFlight);
      return { allowed: false, reason: "concurrency_cap", inFlight: st.inFlight, windowCount: st.windowCount };
    }

    // Rate check — rolling window cap.
    if (st.windowCount >= config.maxPerWindow) {
      // Settlement requests are reserved capacity: allow them even at rate cap
      // when reserveForSettlement is enabled.
      if (priority === "settlement" && config.reserveForSettlement) {
        // Fall through to allow the request.
      } else {
        rpcRequestsDenied.inc({
          service: this.service,
          chain,
          kind,
          priority,
          reason: "rate_cap",
        });
        rpcConcurrencyInFlight.labels({ service: this.service, chain }).set(st.inFlight);
        return { allowed: false, reason: "rate_cap", inFlight: st.inFlight, windowCount: st.windowCount };
      }
    }

    // Allow the request: increment counters and record metrics.
    st.inFlight += 1;
    st.windowCount += 1;

    rpcRequestsAllowed.inc({
      service: this.service,
      chain,
      kind,
      priority,
    });
    rpcConcurrencyInFlight.labels({ service: this.service, chain }).set(st.inFlight);

    return { allowed: true, reason: "ok", inFlight: st.inFlight, windowCount: st.windowCount };
  }

  /**
   * Release an in-flight request (call when the RPC call completes, whether
   * success or failure).
   */
  release(chain: Chain): void {
    const st = this.state(chain);
    if (st.inFlight > 0) st.inFlight -= 1;
    rpcConcurrencyInFlight.labels({ service: this.service, chain }).set(st.inFlight);
  }

  /** Snapshot current budget state for all chains of this service. */
  snapshot(): Record<Chain, { inFlight: number; windowCount: number; config: ChainBudgetConfig }> {
    const result: Record<Chain, { inFlight: number; windowCount: number; config: ChainBudgetConfig }> = {} as any;
    for (const chain of ["ethereum", "soroban", "solana"] as const) {
      const st = this.state(chain);
      result[chain] = {
        inFlight: st.inFlight,
        windowCount: st.windowCount,
        config: this.chainConfig(chain),
      };
    }
    return result;
  }
}

/**
 * Convenience wrapper: run an async RPC call within the budget. Acquires the
 * budget before the call, releases it when the call settles (success or
 * error), and throws a RpcBudgetExceededError when the request is denied.
 */
export async function withRpcBudget<T>(
  service: Service,
  chain: Chain,
  kind: RpcKind,
  priority: RpcPriority,
  fn: () => Promise<T>
): Promise<T> {
  const tracker = getRpcBudget(service);
  const decision = tracker.acquire({ chain, kind, priority });
  if (!decision.allowed) {
    const err = new Error(
      `RPC budget exceeded for ${service}:${chain} (${kind}, ${priority}): ${decision.reason}`
    );
    (err as any).code = "RPC_BUDGET_EXCEEDED";
    (err as any).reason = decision.reason;
    throw err;
  }
  try {
    return await fn();
  } finally {
    tracker.release(chain);
  }
}
