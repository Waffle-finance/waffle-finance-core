/**
 * CI coverage for the local recovery exercise (see e2e/RECOVERY_EXERCISE.md).
 *
 * This test runs the exact same deterministic scenario a contributor runs
 * locally via `pnpm test:recovery` — fixed preimage, derived sha256 hashlock,
 * in-memory HTLC simulators, and no network or environment access. It is the
 * CI-side guarantee that the documented exercise cannot silently rot.
 */

import { describe, expect, it } from "vitest";
import {
  EXERCISE_HASHLOCK,
  EXERCISE_INITIAL_BALANCE,
  EXERCISE_LOCKED_AMOUNT,
  EXERCISE_PREIMAGE,
  EXERCISE_TIMELOCK_SECONDS,
  formatRecoveryExerciseReport,
  runRecoveryExercise,
} from "./recovery-exercise.js";
import { sha256 } from "viem";

describe("local recovery exercise — failed destination leg → permissionless source refund", () => {
  const report = runRecoveryExercise();

  it("completes every documented step exactly as specified in the guide", () => {
    for (const stepRecord of report.steps) {
      expect(stepRecord.ok, `step "${stepRecord.id}" observed: ${stepRecord.observed}`).toBe(true);
    }
    expect(report.ok).toBe(true);
  });

  it("locks then returns the fixed amount to the refund address", () => {
    expect(report.finalRefundBalance).toBe(EXERCISE_INITIAL_BALANCE);
    expect(EXERCISE_LOCKED_AMOUNT).toBeGreaterThan(0n);
  });

  it("reaches the terminal Refunded state with the escrow cleared", () => {
    expect(report.finalStatus).toBe("Refunded");
    expect(report.finalEscrowBalance).toBeUndefined();
  });

  it("recovers without any coordinator, relayer, or resolver authority", () => {
    // The exercise never constructs coordinator/relayer/resolver objects, and
    // the refund step is a direct HTLC call. This assertion keeps that
    // property structural: if someone wires a service into the exercise to
    // make the refund work, this fails and the guide must be rewritten.
    expect(report.coordinatorAuthorityUsed).toBe(false);
  });

  it("uses the fixed preimage commitment documented in the guide", () => {
    // The hashlock rule is the settlement rule: sha256(preimage) == hashlock.
    expect(sha256(EXERCISE_PREIMAGE)).toBe(EXERCISE_HASHLOCK);
    expect(EXERCISE_TIMELOCK_SECONDS).toBe(600);
  });

  it("prints a stable, troubleshooting-friendly report", () => {
    const text = formatRecoveryExerciseReport(report);
    expect(text).toContain("exercise result: PASS");
    expect(text).toContain("final source status: Refunded");
    expect(text).toContain("coordinator authority used: false");
    expect(text).toContain("6-permissionless-source-refund");
  });
});
