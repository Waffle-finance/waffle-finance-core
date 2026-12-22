/**
 * @file order-eligibility.ts
 *
 * Registry-eligibility policy for order work (issue #1097).
 *
 * The resolver's standing in each chain's ResolverRegistry (see
 * `registry-status.ts`) decides whether it may take NEW work.  Duties for
 * orders it has ALREADY accepted are a different matter: walking away from an
 * accepted order is what loses user funds, so those keep running.
 *
 * Policy (also documented in docs/operational-policy.md):
 *
 *   | Registry view of this chain         | New order | In-flight claim | Refund |
 *   |-------------------------------------|-----------|-----------------|--------|
 *   | not configured (probe returns null) | accept    | allow           | allow  |
 *   | active, fresh, last probe succeeded | accept    | allow           | allow  |
 *   | inactive / low_stake / slashed /    | refuse    | allow           | allow  |
 *   |   unbonding / unregistered          |           |                 |        |
 *   | never read / last probe failed      | refuse    | allow           | allow  |
 *   | cached value older than staleAfter  | refuse    | allow           | allow  |
 *
 *   - "New order" is any order this resolver has not accepted yet.  A claim
 *     for an order that was never accepted here counts as new work and is
 *     gated the same way: when the registry is unavailable the resolver cannot
 *     prove it may complete it, so it does not start.
 *   - Refunds are always allowed for accepted orders: they only return funds
 *     and remain safe whatever the resolver's standing.
 *   - Fail closed: any doubt about eligibility (unknown, stale, probe error)
 *     refuses new work.  It never cancels work already accepted.
 */

import type { Logger } from "pino";
import { orderEligibilityDecisionsTotal } from "./metrics.js";
import type { RegistryChain, ResolverLifecycleState } from "./registry-status.js";

/** The subset of `ResolverStatusMonitor` the gate relies on (eases testing). */
export interface RegistryStatusSource {
  getState(chain: RegistryChain): ResolverLifecycleState | undefined;
  isStale(chain: RegistryChain, now?: number): boolean;
  isTracked(chain: RegistryChain): boolean | undefined;
  lastProbeFailed(chain: RegistryChain): boolean;
}

export type IneligibleReason =
  | "registry_unavailable"
  | "registry_stale"
  | "not_active"
  | "not_accepted"
  | "safe_mode"
  | "dry_run";

export type Eligibility =
  | { eligible: true; basis: "registry_active" | "registry_not_configured" | "in_flight" }
  | { eligible: false; reason: IneligibleReason; state?: ResolverLifecycleState };

/**
 * Operational execution mode for the resolver.
 *
 * - `live`: normal operation; eligible work may be submitted on-chain.
 * - `safe`: read-only observation.  No resolver-initiated on-chain write is
 *   permitted; eligibility is still evaluated so candidate state is reported.
 * - `dry_run`: decision logic runs and is reported, but nothing is signed or
 *   broadcast.  Output is explicitly labelled as simulation.
 */
export type ResolverExecutionMode = "live" | "safe" | "dry_run";

/** True when the mode forbids any resolver-initiated on-chain write. */
export function isReadOnlyMode(mode: ResolverExecutionMode): boolean {
  return mode === "safe" || mode === "dry_run";
}

/** The ineligibility reason that corresponds to a read-only execution mode. */
export function readOnlyReason(mode: ResolverExecutionMode): "safe_mode" | "dry_run" | null {
  if (mode === "safe") return "safe_mode";
  if (mode === "dry_run") return "dry_run";
  return null;
}

export type RecoveryAction = "claim" | "refund";

export interface OrderEligibilityGateOptions {
  monitor: RegistryStatusSource;
  log: Logger;
  now?: () => number;
  /** Execution mode; defaults to `live`.  Read-only modes never accept work. */
  mode?: ResolverExecutionMode;
}

/** Map a listener chain label onto a registry chain, or null if no registry exists for it. */
export function toRegistryChain(chain: string): RegistryChain | null {
  if (chain === "ethereum") return "ethereum";
  if (chain === "soroban" || chain === "stellar") return "soroban";
  return null;
}

export class OrderEligibilityGate {
  private readonly monitor: RegistryStatusSource;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly mode: ResolverExecutionMode;
  /** `${chain}:${orderId}` for every order this resolver accepted and has not settled. */
  private readonly accepted = new Set<string>();

  constructor(opts: OrderEligibilityGateOptions) {
    this.monitor = opts.monitor;
    this.log = opts.log.child({ component: "OrderEligibilityGate" });
    this.now = opts.now ?? Date.now;
    this.mode = opts.mode ?? "live";
  }

  /** The execution mode this gate was configured with. */
  getMode(): ResolverExecutionMode {
    return this.mode;
  }

  /** True when this gate is running read-only (safe mode or dry-run). */
  isReadOnly(): boolean {
    return isReadOnlyMode(this.mode);
  }

  /**
   * Whether the resolver may take new work on `chain` right now.
   *
   * In safe mode and dry-run this always reports ineligible with the
   * corresponding reason, so callers can still observe candidate state
   * without treating the order as accepted or settled.
   */
  checkNewWork(chain: string): Eligibility {
    const ro = readOnlyReason(this.mode);
    if (ro !== null) {
      const rc = toRegistryChain(chain);
      const state = rc === null ? undefined : this.monitor.getState(rc);
      return { eligible: false, reason: ro, state };
    }
    const rc = toRegistryChain(chain);
    if (rc === null) return { eligible: true, basis: "registry_not_configured" };

    const tracked = this.monitor.isTracked(rc);
    if (tracked === false) return { eligible: true, basis: "registry_not_configured" };
    if (tracked === undefined || this.monitor.lastProbeFailed(rc)) {
      return { eligible: false, reason: "registry_unavailable", state: this.monitor.getState(rc) };
    }
    const state = this.monitor.getState(rc);
    if (state === undefined) return { eligible: false, reason: "registry_unavailable" };
    if (this.monitor.isStale(rc, this.now())) return { eligible: false, reason: "registry_stale", state };
    if (state !== "active") return { eligible: false, reason: "not_active", state };
    return { eligible: true, basis: "registry_active" };
  }

  /**
   * Try to accept a new order.  Records it as in-flight when eligible so later
   * settlement duties keep running even if eligibility is lost.
   */
  accept(chain: string, orderId: string): Eligibility {
    const key = `${chain}:${orderId}`;
    if (this.accepted.has(key)) return this.record(chain, "accept", orderId, { eligible: true, basis: "in_flight" });
    const decision = this.checkNewWork(chain);
    // Never record acceptance in read-only modes: observation must not imply
    // the order was accepted or settled.
    if (decision.eligible && !this.isReadOnly()) this.accepted.add(key);
    return this.record(chain, "accept", orderId, decision);
  }

  /**
   * Whether a settlement duty may run.  Accepted orders always may; an order
   * this resolver never accepted is new work and goes through `checkNewWork`
   * (claims) or is refused (refunds — nothing of ours to return).
   */
  checkRecovery(chain: string, orderId: string, action: RecoveryAction): Eligibility {
    const ro = readOnlyReason(this.mode);
    if (ro !== null) {
      // Read-only modes report the decision without permitting execution.
      const rc = toRegistryChain(chain);
      const state = rc === null ? undefined : this.monitor.getState(rc);
      return this.record(chain, action, orderId, { eligible: false, reason: ro, state });
    }
    if (this.accepted.has(`${chain}:${orderId}`)) {
      return this.record(chain, action, orderId, { eligible: true, basis: "in_flight" });
    }
    if (action === "refund") {
      return this.record(chain, action, orderId, { eligible: false, reason: "not_accepted" });
    }
    return this.record(chain, action, orderId, this.checkNewWork(chain));
  }

  /** Mark an order settled; it no longer carries recovery duties. */
  complete(chain: string, orderId: string): void {
    this.accepted.delete(`${chain}:${orderId}`);
  }

  isInFlight(chain: string, orderId: string): boolean {
    return this.accepted.has(`${chain}:${orderId}`);
  }

  inFlightCount(): number {
    return this.accepted.size;
  }

  private record(chain: string, action: string, orderId: string, d: Eligibility): Eligibility {
    const readOnly = this.isReadOnly();
    // In read-only modes the metric result is labelled as observation/simulation
    // so dashboards never count these as accepted or settled work.
    const result = d.eligible
      ? readOnly
        ? "observed"
        : "accepted"
      : d.reason;
    orderEligibilityDecisionsTotal.inc({ chain, action, result });
    if (!d.eligible && d.reason !== "not_accepted") {
      const message =
        d.reason === "safe_mode"
          ? "resolver in safe mode — observation only, no on-chain write"
          : d.reason === "dry_run"
            ? "resolver in dry-run — simulated decision, no settlement occurred"
            : "resolver not eligible for new work — skipping order";
      this.log.warn(
        {
          chain,
          action,
          orderId,
          reason: d.reason,
          registryState: d.state ?? "unknown",
          mode: this.mode,
          simulated: readOnly,
        },
        message
      );
    }
    return d;
  }
}
