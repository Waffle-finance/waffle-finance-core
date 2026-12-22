/**
 * @file order-intake.ts
 *
 * Composes the per-order safety layers in front of every resolver event
 * handler:
 *
 *   ResolverWorkLimiter   — dedup, per-order budget, per-chain concurrency (#1096)
 *   OrderEligibilityGate  — registry standing: new work vs in-flight duties (#1097)
 *   ResolverKeyRing       — which signing key owns the order (#1091)
 *
 * The handler body only runs when all three agree, and receives the signer
 * bound to the order (when the chain has a key ring).
 */

import type { Logger } from "pino";
import type { ResolverWorkLimiter, WorkOutcome } from "./work-limiter.js";
import type { Eligibility, OrderEligibilityGate, RecoveryAction } from "./order-eligibility.js";
import type { ResolverKeyRing, ResolverSigner } from "./key-rotation.js";
import type { ResolverWritePolicy } from "./write-policy.js";
import { candidateDecisionsTotal } from "./metrics.js";

export type IntakeResult =
  | { status: "processed" }
  | { status: "skipped"; reason: string }
  | { status: "deferred"; reason: "state_unavailable" }
  | { status: "safe_mode"; reason: string; observed: ObservedCandidate }
  | { status: "dry_run"; planned: PlannedAction }
  | Exclude<WorkOutcome<unknown>, { status: "completed" }>;

export type FinalEligibilityReason =
  | "order_changed"
  | "unsupported_route"
  | "insufficient_timelock"
  | "state_unavailable";

export type FinalEligibilityResult =
  | { eligible: true }
  | { eligible: false; reason: FinalEligibilityReason };

/**
 * Prepared work must not sign or broadcast. No signer is available during
 * preparation or final validation. The final check runs immediately before
 * execute(), which is the only stage permitted to sign or submit a transaction.
 */
export interface PreparedResolverAction {
  validateBeforeSubmit: () => Promise<FinalEligibilityResult>;
  execute: (signer: ResolverSigner | undefined) => Promise<void> | void;
}

export type IntakeHandler = () => Promise<PreparedResolverAction> | PreparedResolverAction;

/** What the resolver observed about a candidate order without acting on it. */
export interface ObservedCandidate {
  chain: string;
  orderId: string;
  action: "order_created" | RecoveryAction;
  eligible: boolean;
  reason?: string;
}

/** The action a dry-run would have taken, plus decision-relevant validation. */
export interface PlannedAction {
  chain: string;
  orderId: string;
  action: "order_created" | RecoveryAction;
  wouldExecute: boolean;
  validation: { eligible: boolean; reason?: string };
  estimate?: unknown;
  simulated: true;
  settled: false;
}

export interface ResolverOrderIntakeOptions {
  limiter: ResolverWorkLimiter;
  gate: OrderEligibilityGate;
  keyRings?: ReadonlyMap<string, ResolverKeyRing>;
  /** Explicit write policy; defaults to normal (write) mode when omitted. */
  writePolicy?: ResolverWritePolicy;
  /** Optional estimator used only in dry-run to report an available estimate. */
  estimate?: (chain: string, orderId: string, action: "order_created" | RecoveryAction) => Promise<unknown> | unknown;
  log: Logger;
}

type Inner =
  | { status: "processed" }
  | { status: "skipped"; reason: string }
  | { status: "deferred"; reason: "state_unavailable" }
  | { status: "safe_mode"; reason: string; observed: ObservedCandidate }
  | { status: "dry_run"; planned: PlannedAction };

/** Skipped work is not remembered, so a replay after eligibility returns can run. */
const REMEMBER_PROCESSED = { remember: (v: Inner) => v.status === "processed" };

export class ResolverOrderIntake {
  private readonly limiter: ResolverWorkLimiter;
  private readonly gate: OrderEligibilityGate;
  private readonly keyRings: ReadonlyMap<string, ResolverKeyRing>;
  private readonly writePolicy: ResolverWritePolicy;
  private readonly estimate?: ResolverOrderIntakeOptions["estimate"];
  private readonly log: Logger;

  constructor(opts: ResolverOrderIntakeOptions) {
    this.limiter = opts.limiter;
    this.gate = opts.gate;
    this.keyRings = opts.keyRings ?? new Map();
    this.writePolicy = opts.writePolicy ?? { mode: "write" };
    this.estimate = opts.estimate;
    this.log = opts.log.child({ component: "ResolverOrderIntake" });
  }

  /** A new order was observed: take it only if the resolver is eligible. */
  async onOrderCreated(chain: string, orderId: string, handler: IntakeHandler): Promise<IntakeResult> {
    const key = { chain, action: "order_created", orderId };
    try {
      return this.unwrap(
        await this.limiter.run(key, async (): Promise<Inner> => {
          const decision = this.gate.accept(chain, orderId);
          if (!decision.eligible) return skipped(decision);

          const gate = this.writePolicy.check("order_created", { chain, orderId });
          if (gate.action === "deny") {
            return this.observeOnly(chain, orderId, "order_created", decision, gate.reason);
          }
          if (gate.action === "simulate") {
            return this.simulate(chain, orderId, "order_created", decision);
          }

          const ring = this.keyRings.get(chain);
          try {
            const prepared = await handler();
            const finalDecision = await prepared.validateBeforeSubmit();
            if (!finalDecision.eligible) {
              this.gate.complete(chain, orderId);
              ring?.releaseOrder(orderId);
              if (finalDecision.reason === "state_unavailable") {
                return { status: "deferred", reason: "state_unavailable" };
              }
              return { status: "skipped", reason: finalDecision.reason };
            }
            const signer = ring?.signerForNewOrder(orderId);
            await prepared.execute(signer);
          } catch (err) {
            this.gate.complete(chain, orderId);
            ring?.releaseOrder(orderId);
            throw err;
          }
          return { status: "processed" };
        }, REMEMBER_PROCESSED),
        key
      );
    } catch (err) {
      this.recordDecision(key, "rejected", "handler_error");
      throw err;
    }
  }

  /**
   * A settlement duty (claim or refund) for an order.  In-flight orders are
   * always served with the key they were accepted with.  On success the order
   * is released from the gate and the key ring.
   */
  async onSettlement(
    chain: string,
    orderId: string,
    action: RecoveryAction,
    handler: IntakeHandler
  ): Promise<IntakeResult> {
    const key = { chain, action, orderId };
    try {
      return this.unwrap(
        await this.limiter.run(key, async (): Promise<Inner> => {
          const decision = this.gate.checkRecovery(chain, orderId, action);
          if (!decision.eligible) return skipped(decision);

          const gate = this.writePolicy.check(action, { chain, orderId });
          if (gate.action === "deny") {
            return this.observeOnly(chain, orderId, action, decision, gate.reason);
          }
          if (gate.action === "simulate") {
            return this.simulate(chain, orderId, action, decision);
          }

          const ring = this.keyRings.get(chain);
          const prepared = await handler();
          const finalDecision = await prepared.validateBeforeSubmit();
          if (!finalDecision.eligible) {
            if (finalDecision.reason === "order_changed") {
              this.gate.complete(chain, orderId);
              ring?.releaseOrder(orderId);
            }
            if (finalDecision.reason === "state_unavailable") {
              return { status: "deferred", reason: "state_unavailable" };
            }
            return { status: "skipped", reason: finalDecision.reason };
          }
          const signer = ring?.signerForOrder(orderId, action);
          await prepared.execute(signer);
          this.gate.complete(chain, orderId);
          ring?.releaseOrder(orderId);
          return { status: "processed" };
        }, REMEMBER_PROCESSED),
        key
      );
    } catch (err) {
      this.recordDecision(key, "rejected", "handler_error");
      throw err;
    }
  }

  /**
   * Safe mode: record what was observed, never request a signer or invoke the
   * handler.  The gate acceptance is released so a later write-mode replay can
   * pick the order up cleanly.
   */
  private observeOnly(
    chain: string,
    orderId: string,
    action: "order_created" | RecoveryAction,
    decision: Eligibility,
    reason: string
  ): Inner {
    const observed: ObservedCandidate = {
      chain,
      orderId,
      action,
      eligible: decision.eligible,
      reason: decision.eligible ? undefined : decision.reason,
    };
    this.gate.complete(chain, orderId);
    this.log.info(
      { mode: "safe_mode", chain, orderId, action, observed, reason },
      "safe mode: settlement submission disabled; candidate observed only"
    );
    return { status: "safe_mode", reason, observed };
  }

  /**
   * Dry-run: exercise eligibility and policy decisions and report the planned
   * action.  Never touches the key ring or the handler, so no signer can be
   * obtained and nothing can be signed or broadcast.
   */
  private async simulate(
    chain: string,
    orderId: string,
    action: "order_created" | RecoveryAction,
    decision: Eligibility
  ): Promise<Inner> {
    let estimate: unknown;
    if (this.estimate) {
      try {
        estimate = await this.estimate(chain, orderId, action);
      } catch (err) {
        this.log.debug({ err, chain, orderId, action }, "dry-run estimate unavailable");
      }
    }
    const planned: PlannedAction = {
      chain,
      orderId,
      action,
      wouldExecute: decision.eligible,
      validation: decision.eligible ? { eligible: true } : { eligible: false, reason: decision.reason },
      estimate,
      simulated: true,
      settled: false,
    };
    this.gate.complete(chain, orderId);
    this.log.info(
      { mode: "dry_run", chain, orderId, action, planned },
      "dry run: no settlement occurred; planned action reported"
    );
    return { status: "dry_run", planned };
  }

  private unwrap(
    outcome: WorkOutcome<Inner>,
    key: { chain: string; action: string; orderId: string }
  ): IntakeResult {
    if (outcome.status === "completed") {
      const value = outcome.value;
      if (value.status === "processed") {
        this.recordDecision(key, "accepted", "eligible");
      } else if (value.status === "skipped") {
        this.recordDecision(key, "rejected", value.reason);
      } else if (value.status === "deferred") {
        this.recordDecision(key, "deferred", value.reason);
      } else if (value.status === "safe_mode") {
        this.recordDecision(key, "deferred", "safe_mode");
      } else if (value.status === "dry_run") {
        this.recordDecision(key, "deferred", "dry_run");
      }
      return value;
    }
    this.log.debug({ outcome }, "order work not executed");
    return outcome;
  }

  private recordDecision(
    key: { chain: string; action: string; orderId: string },
    outcome: "accepted" | "deferred" | "rejected",
    reason: string
  ): void {
    candidateDecisionsTotal.inc({
      chain: key.chain,
      action: key.action,
      outcome,
      reason,
    });
    this.log.info(
      { chain: key.chain, action: key.action, orderId: key.orderId, outcome, reason },
      "resolver candidate decision"
    );
  }
}

function skipped(d: Extract<Eligibility, { eligible: false }>): Inner {
  return { status: "skipped", reason: d.reason };
}
