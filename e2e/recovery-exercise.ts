/**
 * e2e/recovery-exercise.ts
 *
 * Deterministic local recovery exercise — failed destination leg followed by
 * a permissionless source refund.
 *
 * Purpose: give contributors operational intuition for how a bridge order
 * progresses through lock, claim, and refund paths WITHOUT live funds,
 * devnet RPC credentials, or network calls of any kind. The exercise is a
 * fixed-input scenario over the in-memory HTLC simulators (`./sim.js`) and
 * the real SDK secret helpers' hashlock derivation, so the observable state
 * transitions are identical on every run.
 *
 * Reuse:
 *   - `e2e/recovery-exercise.test.ts` runs this module as a vitest case (the
 *     same scenario CI exercises via `pnpm test:recovery`).
 *   - `e2e/RECOVERY_EXERCISE.md` documents the commands, the expected state
 *     transitions, and troubleshooting output for each step below.
 *
 * Determinism notes:
 *   - The preimage is a FIXED constant (not generated), so the hashlock and
 *     every assertion below are stable across runs.
 *   - The hashlock is derived from that constant with viem's sha256 — the
 *     same primitive the EVM/Soroban/Solana settlement paths use — so the
 *     exercise exercises the real commitment rule rather than a made-up one.
 *   - No environment variables are read. No sockets are opened. If this file
 *     ever needs `process.env`, the exercise has stopped being hermetic.
 */

import { sha256 } from "viem";
import { EvmHtlcSim, SorobanHtlcSim, SimError, type Hex } from "./sim.js";

// ── Fixed inputs (stable across every run) ───────────────────────────────────

/** Fixed 32-byte preimage. Never a secret — it is printed in the guide. */
export const EXERCISE_PREIMAGE: Hex =
  "0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";

/** Hashlock derived from the fixed preimage with sha256, the settlement rule. */
export const EXERCISE_HASHLOCK: Hex = sha256(EXERCISE_PREIMAGE);

/** Source-leg timelock, in seconds (within the contracts' [300, 86400] bounds). */
export const EXERCISE_TIMELOCK_SECONDS = 600;

/** Fixed ledger amounts used by the exercise's balance model. */
export const EXERCISE_LOCKED_AMOUNT = 1_000n;
export const EXERCISE_INITIAL_BALANCE = 5_000n;

/** A preimage that does NOT hash to the exercise hashlock (wrong-secret path). */
export const EXERCISE_WRONG_PREIMAGE: Hex =
  "0xffeeffeeffeeffeeffeeffeeffeeffeeffeeffeeffeeffeeffeeffeeffeeffeeff";

// ── Report shape ──────────────────────────────────────────────────────────────

export interface RecoveryExerciseStep {
  /** Stable step identifier, e.g. "1-source-lock". Matches the guide's table. */
  id: string;
  /** One-line description of the action taken. */
  action: string;
  /** The expected outcome for this step, as documented in the guide. */
  expected: string;
  /** What the exercise actually observed (status, error code, or balance). */
  observed: string;
  /** False only when the observed outcome diverges from the expected one. */
  ok: boolean;
}

export interface RecoveryExerciseReport {
  steps: RecoveryExerciseStep[];
  /** Terminal on-chain status of the source order. */
  finalStatus: string;
  /** Refund-address balance after settlement of the ledger. */
  finalRefundBalance: bigint;
  /** Escrow balance held against the source order after settlement. */
  finalEscrowBalance: bigint | undefined;
  /**
   * True when the refund path was exercised without any coordinator,
   * relayer, or resolver authority participating. The exercise never
   * constructs those services, so this is structural, not asserted prose.
   */
  coordinatorAuthorityUsed: false;
  /** True when every step matched its documented expectation. */
  ok: boolean;
}

// ── Exercise runner ───────────────────────────────────────────────────────────

/**
 * Run the deterministic recovery scenario and return a step-by-step report.
 *
 * Scenario (mirrors a real stuck-order incident):
 *   1. Source lock funds the EVM HTLC escrow (status Funded).
 *   2. The destination leg FAILS before any secret is revealed — the
 *      resolver never creates the destination lock (crash / no funds).
 *   3. A beneficiary attempts to claim with an invalid preimage — rejected.
 *   4. Refund is attempted before timelock expiry — rejected (NotExpired).
 *   5. Time advances past the timelock; a late claim with the real preimage
 *      is rejected (Expired) — the refund path is still open.
 *   6. Permissionless source refund succeeds; the ledger settles escrow →
 *      refund address; the order reaches its terminal Refunded state.
 */
export function runRecoveryExercise(): RecoveryExerciseReport {
  const steps: RecoveryExerciseStep[] = [];

  const source = new EvmHtlcSim();
  const destination = new SorobanHtlcSim();

  // Local ledger model: the source escrow holds the locked funds and must
  // return them to the original refund address on refund.
  const refundAddress = "user-refund-address";
  const balances = new Map<string, bigint>([[refundAddress, EXERCISE_INITIAL_BALANCE]]);
  const escrow = new Map<bigint, bigint>();

  // Step 1 — source lock.
  const srcId = source.createOrder({
    hashlock: EXERCISE_HASHLOCK,
    timelockSeconds: EXERCISE_TIMELOCK_SECONDS,
  });
  balances.set(refundAddress, balances.get(refundAddress)! - EXERCISE_LOCKED_AMOUNT);
  escrow.set(srcId, EXERCISE_LOCKED_AMOUNT);
  steps.push(
    mk("1-source-lock",
      `createOrder(hashlock=sha256(fixed preimage), timelock=${EXERCISE_TIMELOCK_SECONDS}s) on the EVM HTLC simulator`,
      "order status becomes Funded; funds move from the refund address into the source escrow",
      `status=${source.getOrder(srcId).status}; refundBalance=${balances.get(refundAddress)}n; escrow=${escrow.get(srcId)}n`,
      source.getOrder(srcId).status === "Funded" &&
        balances.get(refundAddress) === EXERCISE_INITIAL_BALANCE - EXERCISE_LOCKED_AMOUNT &&
        escrow.get(srcId) === EXERCISE_LOCKED_AMOUNT)
  );

  // Step 2 — destination failure injected before secret reveal.
  let destinationFailure: Error | null = null;
  try {
    // The resolver's destination-lock call fails before creating any order.
    throw new Error("destination unavailable");
  } catch (err) {
    destinationFailure = err as Error;
  }
  let destinationHasOrder = true;
  try {
    destination.getOrder(srcId);
  } catch (err) {
    destinationHasOrder = !(err instanceof SimError && err.code === "OrderNotFound");
  }
  steps.push(
    mk("2-destination-failure",
      "resolver destination-lock call fails; no destination order is created",
      "destination leg reports the failure; destination order lookup throws OrderNotFound; source order remains Funded",
      `destination error="${destinationFailure?.message}"; destinationOrderNotFound=${!destinationHasOrder}; sourceStatus=${source.getOrder(srcId).status}`,
      destinationFailure?.message === "destination unavailable" &&
        !destinationHasOrder &&
        source.getOrder(srcId).status === "Funded")
  );

  // Step 3 — invalid-preimage claim attempt (while the window is still open,
  // so the rejection is hashlock-based rather than expiry-based).
  let attackerClaimRejected = false;
  try {
    source.claimOrder(srcId, EXERCISE_WRONG_PREIMAGE);
  } catch (err) {
    attackerClaimRejected = err instanceof SimError && err.code === "InvalidPreimage";
  }
  steps.push(
    mk("3-invalid-preimage-rejected",
      "claimOrder(wrong preimage) against the source order",
      "rejected with InvalidPreimage; order stays Funded",
      `rejectedWith=InvalidPreimage:${attackerClaimRejected}; status=${source.getOrder(srcId).status}`,
      attackerClaimRejected && source.getOrder(srcId).status === "Funded")
  );

  // Step 4 — premature refund attempt.
  let prematureRefundBlocked = false;
  try {
    source.refundOrder(srcId);
  } catch (err) {
    prematureRefundBlocked = err instanceof SimError && err.code === "NotExpired";
  }
  steps.push(
    mk("4-refund-before-expiry-rejected",
      `refundOrder(srcId) with ${EXERCISE_TIMELOCK_SECONDS}s of the timelock still remaining`,
      "rejected with NotExpired; order stays Funded",
      `rejectedWith=NotExpired:${prematureRefundBlocked}; status=${source.getOrder(srcId).status}`,
      prematureRefundBlocked && source.getOrder(srcId).status === "Funded")
  );

  // Step 5 — timelock expiry: late claim with the REAL preimage is rejected,
  // and the refund path stays open.
  source.advanceTime(EXERCISE_TIMELOCK_SECONDS + 1);
  let lateClaimRejected = false;
  try {
    source.claimOrder(srcId, EXERCISE_PREIMAGE);
  } catch (err) {
    lateClaimRejected = err instanceof SimError && err.code === "Expired";
  }
  steps.push(
    mk("5-expiry-late-claim-rejected",
      `advanceTime(${EXERCISE_TIMELOCK_SECONDS + 1}s) then claimOrder(real preimage)`,
      "claim rejected with Expired even with the valid preimage; order stays Funded",
      `rejectedWith=Expired:${lateClaimRejected}; status=${source.getOrder(srcId).status}`,
      lateClaimRejected && source.getOrder(srcId).status === "Funded")
  );

  // Step 6 — permissionless source refund. Only the chain (simulator) is
  // involved: no coordinator, relayer, or resolver authority exists in this
  // scenario, which is the point the exercise demonstrates.
  let refundSucceeded = true;
  try {
    source.refundOrder(srcId);
  } catch {
    refundSucceeded = false;
  }
  const finalStatus = source.getOrder(srcId).status;

  // Settle the ledger exactly as the chain would: escrow → refund address.
  const locked = escrow.get(srcId);
  escrow.delete(srcId);
  balances.set(refundAddress, balances.get(refundAddress)! + locked!);

  steps.push(
    mk("6-permissionless-source-refund",
      "refundOrder(srcId) called directly against the source HTLC — no coordinator, relayer, or resolver authority",
      "refund succeeds; terminal status Refunded; escrow returns funds to the refund address",
      `refundSucceeded=${refundSucceeded}; status=${finalStatus}; refundBalance=${balances.get(refundAddress)}n; escrowRemaining=${escrow.get(srcId) ?? "none"}`,
      refundSucceeded &&
        finalStatus === "Refunded" &&
        balances.get(refundAddress) === EXERCISE_INITIAL_BALANCE &&
        escrow.get(srcId) === undefined)
  );

  return {
    steps,
    finalStatus,
    finalRefundBalance: balances.get(refundAddress)!,
    finalEscrowBalance: escrow.get(srcId),
    coordinatorAuthorityUsed: false,
    ok: steps.every((s) => s.ok),
  };
}

function mk(
  id: string,
  action: string,
  expected: string,
  observed: string,
  ok: boolean
): RecoveryExerciseStep {
  return { id, action, expected, observed, ok };
}

// ── Console formatting (used by the guide's expected output) ─────────────────

/** Render the report in the stable shape documented in RECOVERY_EXERCISE.md. */
export function formatRecoveryExerciseReport(report: RecoveryExerciseReport): string {
  const lines: string[] = [];
  lines.push("WaffleFinance local recovery exercise — failed destination leg → permissionless source refund");
  lines.push("");
  for (const s of report.steps) {
    lines.push(`[${s.ok ? "ok" : "FAIL"}] ${s.id} — ${s.action}`);
    lines.push(`        expected: ${s.expected}`);
    lines.push(`        observed: ${s.observed}`);
  }
  lines.push("");
  lines.push(`final source status: ${report.finalStatus}`);
  lines.push(`final refund balance: ${report.finalRefundBalance}n`);
  lines.push(`coordinator authority used: ${report.coordinatorAuthorityUsed}`);
  lines.push(report.ok ? "exercise result: PASS" : "exercise result: FAIL");
  return lines.join("\n");
}
