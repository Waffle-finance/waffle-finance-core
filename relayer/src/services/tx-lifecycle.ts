/**
 * @fileoverview Shared transaction lifecycle outcome types for the relayer.
 *
 * Problem
 * -------
 * A transaction can fail at five distinct stages before it ever reaches the
 * chain, and at two further stages afterward.  Collapsing all of these into a
 * single generic failure makes retry safety ambiguous:
 *
 *   - A simulation failure means the transaction was NEVER sent; retrying
 *     with the same parameters is pointless.
 *   - A broadcast rejection means the transaction was NEVER sent; retrying
 *     with fresh nonce/fee may work.
 *   - A send-timeout means the transaction MAY be in the mempool; a blind
 *     retry risks a double-send.
 *   - A revert means the transaction WAS sent and confirmed, but failed
 *     on-chain; retrying will also revert.
 *
 * Solution
 * --------
 * `TxLifecycleOutcome` is a discriminated union that covers every possible
 * result of a transaction attempt. All relayer settlement services produce
 * and consume this type instead of ad-hoc strings or generic Error objects.
 *
 * Usage
 * -----
 * ```ts
 * import { classifyOutcome, isSafeToRetry } from './tx-lifecycle.js';
 *
 * try {
 *   await sendTransaction(...);
 * } catch (err) {
 *   const outcome = classifyOutcome(err, 'ethereum');
 *   if (isSafeToRetry(outcome)) { ... }
 * }
 * ```
 *
 * Retry safety rules (enforced by `isSafeToRetry` and `isAmbiguous`):
 * ------------------------------------------------------------------
 *   preflight_failed   → safe to retry (nothing was sent)
 *   simulation_failed  → safe to retry (nothing was sent)
 *   signing_failed     → safe to retry (nothing was sent)
 *   broadcast_rejected → safe to retry with updated params (nothing was sent)
 *   send_timeout       → NOT safe to blindly retry (tx may be in-flight);
 *                        reuse the known txRef, await confirmation first
 *   pending            → NOT a failure; await confirmation
 *   confirmed          → NOT a failure; terminal success
 *   reverted           → NOT safe to retry (on-chain failure)
 */

// ---------------------------------------------------------------------------
// Core discriminated union
// ---------------------------------------------------------------------------

/**
 * Every possible outcome of a single transaction attempt, from construction
 * through on-chain finality.
 *
 * The `stage` field is the discriminant and maps to a specific lifecycle
 * position:
 *
 *   preflight_failed   — validation failed before the transaction was built.
 *                        No signature, no broadcast. Safe to retry.
 *   simulation_failed  — dry-run simulation returned an error. No signature,
 *                        no broadcast. Safe to retry (or fix params).
 *   signing_failed     — key load or signing step threw. No signature, no
 *                        broadcast. Safe to retry (usually a config problem).
 *   broadcast_rejected — provider rejected the raw bytes (bad nonce, low
 *                        fee, rate-limit 429). No confirmation. Safe to retry
 *                        with corrected params.
 *   send_timeout       — network timeout or no response from the node AFTER
 *                        or DURING broadcast. The transaction MAY be in the
 *                        mempool. `txRef` must be preserved and polled before
 *                        any retry. NOT safe to blindly retry.
 *   pending            — broadcast confirmed by the provider; waiting for
 *                        block inclusion / finality.
 *   confirmed          — included in a block at the required commitment
 *                        level. Terminal success.
 *   reverted           — included in a block but execution failed (EVM
 *                        revert or Stellar operation error). NOT retryable.
 */
export type TxLifecycleStage =
  | 'preflight_failed'
  | 'simulation_failed'
  | 'signing_failed'
  | 'broadcast_rejected'
  | 'send_timeout'
  | 'pending'
  | 'confirmed'
  | 'reverted';

/** Shared fields present in every outcome variant. */
interface OutcomeBase {
  /** The lifecycle stage that produced this outcome. */
  readonly stage: TxLifecycleStage;
  /** Human-readable detail for logs and operator dashboards. */
  readonly detail?: string;
}

/** A transaction attempt that never reached broadcast. */
export interface PreflightFailedOutcome extends OutcomeBase {
  readonly stage: 'preflight_failed';
  /** The specific check that failed (e.g. 'balance', 'address_format'). */
  readonly check?: string;
}

/** Simulation (dry-run) returned an error before broadcast. */
export interface SimulationFailedOutcome extends OutcomeBase {
  readonly stage: 'simulation_failed';
  /** Raw simulation error (chain-specific). */
  readonly simulationError?: unknown;
}

/** The signing step threw (key missing, HSM unavailable, etc.). */
export interface SigningFailedOutcome extends OutcomeBase {
  readonly stage: 'signing_failed';
}

/**
 * The node rejected the transaction bytes (nonce conflict, fee too low, etc.).
 * Nothing was mined. Retrying with corrected params is safe.
 */
export interface BroadcastRejectedOutcome extends OutcomeBase {
  readonly stage: 'broadcast_rejected';
  /** Provider-level reason code if available (e.g. 'nonce_too_low'). */
  readonly reason?: string;
}

/**
 * The network request timed out during or after broadcast.
 * The transaction MAY be in the mempool. Never treat as a definitive failure.
 * Preserve `txRef` and poll for confirmation before rebuilding the transaction.
 */
export interface SendTimeoutOutcome extends OutcomeBase {
  readonly stage: 'send_timeout';
  /**
   * Known transaction reference (hash / signature) if the broadcast
   * completed before the timeout.  MUST be reused on the next attempt
   * instead of sending a new transaction.
   */
  readonly txRef?: string;
}

/** Transaction is in the mempool or pending finality. */
export interface PendingOutcome extends OutcomeBase {
  readonly stage: 'pending';
  /** Known transaction reference. */
  readonly txRef: string;
  /** Commitment level observed so far (chain-specific). */
  readonly commitment?: string;
}

/** Transaction was included at the required commitment level. */
export interface ConfirmedOutcome extends OutcomeBase {
  readonly stage: 'confirmed';
  /** Transaction reference (hash / signature). */
  readonly txRef: string;
  /** Block or slot number, if available. */
  readonly blockNumber?: number;
  /** Commitment level achieved. */
  readonly commitment?: string;
}

/**
 * Transaction was included but execution failed (EVM revert, Stellar op error).
 * Not retryable with the same parameters.
 */
export interface RevertedOutcome extends OutcomeBase {
  readonly stage: 'reverted';
  /** Transaction reference. */
  readonly txRef: string;
  /** On-chain error code or message. */
  readonly onChainError?: unknown;
}

/** All outcome variants combined. */
export type TxLifecycleOutcome =
  | PreflightFailedOutcome
  | SimulationFailedOutcome
  | SigningFailedOutcome
  | BroadcastRejectedOutcome
  | SendTimeoutOutcome
  | PendingOutcome
  | ConfirmedOutcome
  | RevertedOutcome;

// ---------------------------------------------------------------------------
// Retry-safety predicates
// ---------------------------------------------------------------------------

/**
 * Returns true when the outcome guarantees that no transaction was broadcast
 * and a fresh attempt is safe.
 *
 * Stages: preflight_failed | simulation_failed | signing_failed
 */
export function isPreBroadcast(outcome: TxLifecycleOutcome): boolean {
  return (
    outcome.stage === 'preflight_failed' ||
    outcome.stage === 'simulation_failed' ||
    outcome.stage === 'signing_failed'
  );
}

/**
 * Returns true when the outcome is a definitive terminal failure.
 * Retrying with the same parameters will not help.
 *
 * Stages: simulation_failed | signing_failed | reverted
 *
 * Note: `broadcast_rejected` is NOT terminal — corrected params may succeed.
 * Note: `preflight_failed` is NOT terminal — fixing the input may succeed.
 */
export function isDefinitiveFailure(outcome: TxLifecycleOutcome): boolean {
  return outcome.stage === 'simulation_failed' || outcome.stage === 'reverted';
}

/**
 * Returns true when the outcome is ambiguous — the transaction may or may not
 * be in-flight. Any retry MUST reuse `txRef` rather than building a new tx.
 *
 * Stage: send_timeout
 */
export function isAmbiguous(outcome: TxLifecycleOutcome): boolean {
  return outcome.stage === 'send_timeout';
}

/**
 * Returns true when a fresh retry attempt is safe.
 *
 * Safe stages: preflight_failed | broadcast_rejected | signing_failed
 *
 * NOT safe: send_timeout (ambiguous — may already be in-flight),
 *           simulation_failed / reverted (definitively failed — fix params),
 *           pending / confirmed (not a failure).
 */
export function isSafeToRetry(outcome: TxLifecycleOutcome): boolean {
  return (
    outcome.stage === 'preflight_failed' ||
    outcome.stage === 'broadcast_rejected' ||
    outcome.stage === 'signing_failed'
  );
}

/**
 * Returns true when the outcome represents terminal success.
 */
export function isConfirmed(outcome: TxLifecycleOutcome): boolean {
  return outcome.stage === 'confirmed';
}

// ---------------------------------------------------------------------------
// Canonical error class
// ---------------------------------------------------------------------------

/**
 * Thrown by settlement actions to surface a structured lifecycle outcome.
 *
 * Callers check `err instanceof TxLifecycleError` and use `err.outcome.stage`
 * to route to the correct handler instead of matching provider error text.
 *
 * @example
 * ```ts
 * throw new TxLifecycleError({
 *   stage: 'send_timeout',
 *   txRef: broadcastedSignature,
 *   detail: 'RPC connection dropped after sendRawTransaction',
 * });
 * ```
 */
export class TxLifecycleError extends Error {
  readonly outcome: TxLifecycleOutcome;

  constructor(outcome: TxLifecycleOutcome) {
    const ref = 'txRef' in outcome && outcome.txRef ? ` txRef=${outcome.txRef}` : '';
    super(
      `[tx-lifecycle] stage=${outcome.stage}${ref}` +
        (outcome.detail ? ` detail=${outcome.detail}` : ''),
    );
    this.name = 'TxLifecycleError';
    this.outcome = outcome;
  }
}

// ---------------------------------------------------------------------------
// FaultClass mapping
// ---------------------------------------------------------------------------

import type { FaultClass } from '../utils/retry-engine.js';

/**
 * Map a lifecycle outcome to a `FaultClass` for the RetryEngine.
 *
 * This replaces regex matching on provider error text with a typed stage
 * check. The RetryEngine uses this to decide delay and circuit-breaker
 * behaviour.
 *
 * | Stage              | FaultClass           | Rationale                               |
 * |--------------------|---------------------|-----------------------------------------|
 * | preflight_failed   | transient           | Input was invalid; correct and retry    |
 * | simulation_failed  | terminal            | Same params will fail again             |
 * | signing_failed     | transient           | Key/HSM issue; may resolve              |
 * | broadcast_rejected | transient           | Nonce/fee fixable; retry with backoff   |
 * | send_timeout       | confirmation_delay  | In-flight; await before next attempt    |
 * | pending            | confirmation_delay  | Awaiting finality                       |
 * | confirmed          | (not a failure)     | n/a                                     |
 * | reverted           | terminal            | On-chain failure; not retryable         |
 */
export function outcomeToFaultClass(outcome: TxLifecycleOutcome): FaultClass {
  switch (outcome.stage) {
    case 'preflight_failed':   return 'transient';
    case 'simulation_failed':  return 'terminal';
    case 'signing_failed':     return 'transient';
    case 'broadcast_rejected': return 'transient';
    case 'send_timeout':       return 'confirmation_delay';
    case 'pending':            return 'confirmation_delay';
    case 'confirmed':          return 'transient'; // shouldn't reach retry path
    case 'reverted':           return 'terminal';
  }
}

// ---------------------------------------------------------------------------
// Classification helpers
// ---------------------------------------------------------------------------

/**
 * Classify a raw error thrown during the preflight stage (before the
 * transaction was built) into a `TxLifecycleOutcome`.
 *
 * Callers that run explicit validation before building a transaction should
 * catch errors and pass them here, then throw the resulting
 * `TxLifecycleError`.
 */
export function classifyPreflightError(err: unknown, check?: string): PreflightFailedOutcome {
  return {
    stage: 'preflight_failed',
    check,
    detail: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Classify a raw error thrown during simulation (dry-run) into a
 * `TxLifecycleOutcome`.
 */
export function classifySimulationError(err: unknown): SimulationFailedOutcome {
  return {
    stage: 'simulation_failed',
    simulationError: err,
    detail: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Classify a network timeout that occurred during or after broadcast.
 *
 * The `txRef` must be passed if it was obtained before the timeout — this
 * is the ONLY way a subsequent retry can avoid a double-send.
 */
export function classifySendTimeout(
  err: unknown,
  txRef?: string,
): SendTimeoutOutcome {
  return {
    stage: 'send_timeout',
    txRef,
    detail: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Fault classifier for the RetryEngine that handles `TxLifecycleError`
 * instances. Install this as the `classifier` option on `RetryEngine.run()`.
 *
 * Returns `null` for non-`TxLifecycleError` errors so the default classifier
 * takes over for unstructured provider errors that have not yet been migrated.
 */
export function lifecycleFaultClassifier(err: unknown): FaultClass | null {
  if (err instanceof TxLifecycleError) {
    return outcomeToFaultClass(err.outcome);
  }
  return null;
}
