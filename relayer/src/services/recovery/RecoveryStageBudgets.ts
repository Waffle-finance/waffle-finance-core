/**
 * @fileoverview Per-stage time budgets for recovery workers.
 *
 * Problem
 * -------
 * A stuck RPC request or an unbounded confirmation poll can hold a recovery
 * worker indefinitely, delaying unrelated orders until the process is
 * restarted. Without explicit per-stage budgets there is no way to bound
 * worst-case job duration, distinguish a timeout from a permanent failure,
 * or hand a post-broadcast stall off to reconciliation rather than
 * starting a duplicate transaction.
 *
 * Solution
 * --------
 * This module defines:
 *
 *  1. `StageBudgets` — the validated set of wall-clock limits for each
 *     recovery stage (state lookup, fee estimation, tx preparation,
 *     broadcast, confirmation waiting, full attempt).
 *
 *  2. `StageTimeoutError` — a typed error that carries the stage name and
 *     the budget that was exceeded. Recovery infrastructure catches this
 *     class specifically to route to the correct outcome category:
 *       - pre-broadcast stages → `transient` (safe to retry)
 *       - broadcast / confirmation → `ambiguous` (tx may be in-flight;
 *         hand off to reconciliation, do NOT start a fresh transaction)
 *
 *  3. `withStageBudget(promise, stage, budgets)` — races a promise against
 *     a stage-specific timer. On expiry it cancels the timer and throws
 *     `StageTimeoutError`. On completion it clears the timer so no leaked
 *     handle remains after a fast success.
 *
 *  4. `validateStageBudgets(partial)` — merges caller-supplied overrides
 *     with the defaults, clamping each value to its minimum sensible floor
 *     so a misconfigured override cannot collapse a budget to zero or below.
 *
 * Stage model
 * -----------
 *   state_lookup      — load account / query on-chain order status
 *   fee_estimation    — estimate gas / fee
 *   tx_preparation    — build + sign the transaction
 *   broadcast         — submit raw bytes to the node
 *   confirmation      — wait for the required commitment level
 *   full_attempt      — total wall-clock cap for one recovery attempt;
 *                       must be ≥ sum of all other stages
 *
 * Retry safety rules (outcome-by-stage)
 * --------------------------------------
 * | Stage          | Outcome on timeout | Action                            |
 * |----------------|--------------------|-----------------------------------|
 * | state_lookup   | transient          | Retry with backoff                |
 * | fee_estimation | transient          | Retry with backoff                |
 * | tx_preparation | transient          | Retry with backoff                |
 * | broadcast      | ambiguous          | Poll tx ref; do not re-broadcast  |
 * | confirmation   | ambiguous          | Poll tx ref; do not re-submit     |
 * | full_attempt   | ambiguous          | Same as confirmation              |
 *
 * Usage
 * -----
 * ```ts
 * import { withStageBudget, validateStageBudgets, DEFAULT_STAGE_BUDGETS }
 *   from './RecoveryStageBudgets.js';
 *
 * // Use defaults:
 * const status = await withStageBudget(
 *   rpc.getAccountInfo(address),
 *   'state_lookup',
 *   DEFAULT_STAGE_BUDGETS,
 * );
 *
 * // Override for a specific job:
 * const budgets = validateStageBudgets({ confirmation: 20_000 });
 * await withStageBudget(waitForFinality(sig), 'confirmation', budgets);
 * ```
 */

// ---------------------------------------------------------------------------
// Stage names
// ---------------------------------------------------------------------------

/**
 * Every named stage in the recovery execution pipeline.
 *
 * The order reflects execution sequence; `full_attempt` is the outer cap.
 */
export type RecoveryStage =
  | 'state_lookup'
  | 'fee_estimation'
  | 'tx_preparation'
  | 'broadcast'
  | 'confirmation'
  | 'full_attempt';

// ---------------------------------------------------------------------------
// StageTimeoutError
// ---------------------------------------------------------------------------

/**
 * Thrown by `withStageBudget` when a recovery stage exceeds its time budget.
 *
 * Callers check `err instanceof StageTimeoutError` and inspect `err.stage`
 * to route to the right outcome category — pre-broadcast stages are
 * transient (safe to retry), broadcast and confirmation are ambiguous
 * (the transaction may have landed; do not start a duplicate).
 */
export class StageTimeoutError extends Error {
  /** The stage that timed out. */
  readonly stage: RecoveryStage;
  /** The budget (ms) that was exceeded. */
  readonly budgetMs: number;
  /**
   * Known transaction reference (hash / signature) at the time of the
   * timeout, when the caller supplied one. Present only for `broadcast`
   * and `confirmation` stages; undefined for pre-broadcast stages.
   *
   * When set, the transaction may be in-flight. The caller MUST persist
   * this reference for reconciliation and MUST NOT submit a new transaction
   * with the same parameters.
   */
  readonly txRef?: string;

  constructor(stage: RecoveryStage, budgetMs: number, txRef?: string) {
    super(
      `[recovery] stage=${stage} timed out after ${budgetMs}ms` +
        (isPostBroadcastStage(stage)
          ? ' — transaction may be in-flight; handing off to reconciliation'
          : ' — no transaction was submitted; safe to retry'),
    );
    this.name = 'StageTimeoutError';
    this.stage = stage;
    this.budgetMs = budgetMs;
    this.txRef = txRef;
  }
}

// ---------------------------------------------------------------------------
// StageBudgets
// ---------------------------------------------------------------------------

/**
 * Validated wall-clock time limits (ms) for each recovery stage.
 * All values are positive integers; `full_attempt` is always ≥ the sum
 * of all other stages after `validateStageBudgets` runs.
 */
export interface StageBudgets {
  /** Load account / query on-chain status (ms). */
  state_lookup: number;
  /** Estimate gas / fee (ms). */
  fee_estimation: number;
  /** Build + sign the transaction (ms). */
  tx_preparation: number;
  /** Submit raw bytes to the node (ms). */
  broadcast: number;
  /** Wait for the required commitment level (ms). */
  confirmation: number;
  /**
   * Total wall-clock cap for one recovery attempt (ms).
   * Must be ≥ sum of all other budgets.
   */
  full_attempt: number;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/**
 * Operational defaults derived from observed p99 durations:
 *
 *   state_lookup   10 s — Horizon /accounts or eth_call: p99 < 3 s, 10 s is
 *                         generous enough to absorb a degraded-but-alive node.
 *   fee_estimation  8 s — eth_estimateGas / Horizon fee stats: fast path < 2 s.
 *   tx_preparation  5 s — entirely local CPU + signing; failures here are bugs.
 *   broadcast      15 s — sendRawTransaction / Horizon submitTransaction:
 *                         p99 < 5 s; 15 s covers a backlogged mempool.
 *   confirmation   60 s — waiting for finality: Ethereum ~15–30 s for 1 conf,
 *                         Stellar ~5–8 s, Solana ~15 s; 60 s covers slow epochs.
 *   full_attempt  120 s — outer cap; ≥ sum of the above (98 s) with headroom.
 */
export const DEFAULT_STAGE_BUDGETS: Readonly<StageBudgets> = Object.freeze({
  state_lookup: 10_000,
  fee_estimation: 8_000,
  tx_preparation: 5_000,
  broadcast: 15_000,
  confirmation: 60_000,
  full_attempt: 120_000,
});

// ---------------------------------------------------------------------------
// Floor limits (minimum sensible values per stage)
// ---------------------------------------------------------------------------

/**
 * Minimum allowed budget per stage (ms). Values below these floors are
 * clamped by `validateStageBudgets` and a warning is returned to the caller.
 *
 * Tests may pass values as low as 1 ms; production code should stay above
 * the defaults. These floors prevent a misconfigured 0 or negative value
 * from collapsing a budget into an immediate-fire timeout.
 */
export const STAGE_BUDGET_FLOORS: Readonly<Record<RecoveryStage, number>> = Object.freeze({
  state_lookup: 100,
  fee_estimation: 100,
  tx_preparation: 100,
  broadcast: 100,
  confirmation: 100,
  full_attempt: 500,
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface BudgetValidationResult {
  budgets: StageBudgets;
  /** Warning messages for values that were clamped to their floor. */
  warnings: string[];
}

/**
 * Merge caller-supplied overrides with `DEFAULT_STAGE_BUDGETS`, clamp
 * each value to its floor, and enforce the invariant that `full_attempt`
 * is at least as large as the sum of all other stage budgets.
 *
 * Returns a fully populated, validated `StageBudgets` and a list of
 * human-readable warnings for any clamped value.
 */
export function validateStageBudgets(
  overrides: Partial<StageBudgets> = {},
): BudgetValidationResult {
  const warnings: string[] = [];
  const result = { ...DEFAULT_STAGE_BUDGETS };

  const stages: Array<Exclude<RecoveryStage, 'full_attempt'>> = [
    'state_lookup',
    'fee_estimation',
    'tx_preparation',
    'broadcast',
    'confirmation',
  ];

  // Apply and clamp per-stage overrides.
  for (const stage of stages) {
    const raw = overrides[stage];
    if (raw === undefined) continue;
    const floor = STAGE_BUDGET_FLOORS[stage];
    if (raw < floor) {
      warnings.push(
        `stage=${stage} budget ${raw}ms is below the minimum ${floor}ms; clamped to ${floor}ms`,
      );
      result[stage] = floor;
    } else {
      result[stage] = raw;
    }
  }

  // full_attempt: must be at least the sum of all stage budgets.
  const stageSum = stages.reduce((acc, s) => acc + result[s], 0);
  const rawFull = overrides.full_attempt ?? DEFAULT_STAGE_BUDGETS.full_attempt;
  const floorFull = Math.max(STAGE_BUDGET_FLOORS.full_attempt, stageSum);
  if (rawFull < floorFull) {
    warnings.push(
      `stage=full_attempt budget ${rawFull}ms is less than stage sum ${stageSum}ms; clamped to ${floorFull}ms`,
    );
    result.full_attempt = floorFull;
  } else {
    result.full_attempt = rawFull;
  }

  return { budgets: result, warnings };
}

// ---------------------------------------------------------------------------
// Post-broadcast predicate
// ---------------------------------------------------------------------------

/**
 * Returns `true` for stages where a timeout means the transaction may
 * have landed on-chain. Recovery infrastructure uses this to decide
 * whether a timed-out stage is `ambiguous` (do not retry with a new tx)
 * or `transient` (safe to retry from scratch).
 */
export function isPostBroadcastStage(stage: RecoveryStage): boolean {
  return stage === 'broadcast' || stage === 'confirmation' || stage === 'full_attempt';
}

// ---------------------------------------------------------------------------
// withStageBudget
// ---------------------------------------------------------------------------

/**
 * Race `promise` against a timer set to `budgets[stage]` milliseconds.
 *
 * - If `promise` resolves or rejects before the timer fires, the timer is
 *   cleared and the original result is propagated.
 * - If the timer fires first, `StageTimeoutError` is thrown. The original
 *   promise continues to run in the background — it cannot be cancelled —
 *   but the worker is released immediately by this function's rejection.
 *
 * The `txRef` parameter should be supplied for `broadcast` and
 * `confirmation` stages when the transaction reference is known before
 * calling this function. It is attached to the thrown `StageTimeoutError`
 * so the caller can persist it for reconciliation before the exception
 * propagates.
 *
 * @example
 * ```ts
 * // State lookup with default budget:
 * const info = await withStageBudget(
 *   rpc.getAccountInfo(addr),
 *   'state_lookup',
 *   DEFAULT_STAGE_BUDGETS,
 * );
 *
 * // Confirmation with known signature preserved on timeout:
 * try {
 *   await withStageBudget(
 *     waitForFinality(sig),
 *     'confirmation',
 *     budgets,
 *     sig,          // ← txRef preserved on StageTimeoutError
 *   );
 * } catch (err) {
 *   if (err instanceof StageTimeoutError && err.txRef) {
 *     store.ackSubmission(orderId, err.txRef);
 *   }
 *   throw err;
 * }
 * ```
 */
export async function withStageBudget<T>(
  promise: Promise<T>,
  stage: RecoveryStage,
  budgets: StageBudgets,
  txRef?: string,
): Promise<T> {
  const budgetMs = budgets[stage];

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new StageTimeoutError(stage, budgetMs, txRef));
    }, budgetMs);

    // Clear the timer whether the work resolved or rejected, so no leaked
    // handle persists after a fast path.
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err)   => { clearTimeout(timer); reject(err); },
    );
  });
}

// ---------------------------------------------------------------------------
// StageTimeoutErrorWithRef (internal extension)
// ---------------------------------------------------------------------------

/**
 * Internal subclass that also carries the known transaction reference.
 * Callers check `err instanceof StageTimeoutError` (the public base class);
 * the `txRef` property is available on both.
 */
class StageTimeoutErrorWithRef extends StageTimeoutError {
  /** Known transaction reference at the time of the timeout, if any. */
  readonly txRef?: string;

  constructor(stage: RecoveryStage, budgetMs: number, txRef?: string) {
    super(stage, budgetMs, txRef);
    this.name = 'StageTimeoutError';
    this.txRef = txRef;
  }
}

// Re-export so callers can read txRef without importing the internal class.
declare module './RecoveryStageBudgets.js' {
  interface StageTimeoutError {
    /** Known transaction reference at the time of the timeout, if any. */
    readonly txRef?: string;
  }
}
