/**
 * Example: inspect an order and decide whether to claim, wait, or refund.
 *
 * This example shows how to use public SDK methods to evaluate the current
 * coordinator state of an order and derive a recovery action.  It does NOT
 * submit any transaction — wallet signing is left entirely to the caller so
 * that this code can run in environments with no live RPC or production
 * credentials.
 *
 * ⚠️  IMPORTANT LIMITATION
 * The decision returned here is based on the coordinator's last known state.
 * It does NOT perform an on-chain read.  An order the coordinator considers
 * eligible for refund may already be claimed on-chain (e.g. the relayer
 * acted just before you read the coordinator).  Always verify the on-chain
 * order status and timelock against the current block/ledger timestamp before
 * constructing a transaction.  See docs/SAFE_RECOVERY_GUIDE.md for the full
 * on-chain check procedure for each chain.
 *
 * Security notes
 * ──────────────
 * • This example never logs the preimage and never calls claimOrder /
 *   refundOrder automatically.  It returns a RecoveryAction that the caller
 *   must act on with their own signer.
 * • A preimage must only be passed to claimOrder after you have verified
 *   that the on-chain hashlock matches sha256(preimage) and the timelock has
 *   not expired.  The verifyPreimage helper from @wafflefinance/sdk/secrets
 *   covers that check.
 *
 * `packages/sdk/test/examples.test.ts` exercises this module so a renamed
 * export fails CI instead of going stale.
 */

import {
  isTerminal,
  nextStatesOf,
  type OrderStatus,
} from "../src/state-machine/index.js";
import type { Order } from "../src/types/index.js";

// ── Types returned to callers ────────────────────────────────────────────────

/** The action the caller should take given the current order state. */
export type RecoveryAction =
  /**
   * The order has already reached a terminal state.  No on-chain action is
   * needed.  `status` names the terminal state for display purposes.
   */
  | { action: "none"; reason: "already_terminal"; status: OrderStatus }
  /**
   * The timelock has not yet expired and the order is still active.  Wait
   * until `waitUntilMs` before reconsidering.
   */
  | { action: "wait"; reason: "timelock_active"; waitUntilMs: number }
  /**
   * The timelock has passed.  The caller should build and sign a refund
   * transaction on `chain` for `onChainOrderId`.  The caller must still
   * verify on-chain order state before submitting — the coordinator may lag.
   */
  | {
      action: "refund";
      chain: string;
      onChainOrderId: string;
      timelockExpiredAtMs: number;
    }
  /**
   * The preimage has been revealed and the destination timelock has not yet
   * expired.  The caller should build and sign a claim transaction on `chain`
   * for `onChainOrderId` using the provided `preimage`.
   *
   * Never log or persist `preimage` outside your signing flow.
   */
  | {
      action: "claim";
      chain: string;
      onChainOrderId: string;
      preimage: `0x${string}`;
    }
  /**
   * The coordinator state does not contain enough information to decide.
   * This is not an error — it means the swap has not progressed to a
   * recoverable state yet (e.g. announced but no funds locked).
   */
  | { action: "wait"; reason: "insufficient_state" };

// ── Minimal client interface ─────────────────────────────────────────────────

/**
 * The minimum coordinator surface needed by this example.  Using an interface
 * rather than a concrete class allows the caller to inject a mock, a caching
 * proxy, or a CoordinatorClient-backed wrapper without any change to the
 * example logic.
 *
 * To use with the real CoordinatorClient, wrap it:
 *
 *   const coordinator = new CoordinatorClient({ baseUrl: "..." });
 *   const client: RecoveryOrderClient = {
 *     async getOrder(orderId) {
 *       const wire = await coordinator.getOrder(orderId);
 *       return wire ? toOrder(wire) : null;
 *     },
 *   };
 */
export interface RecoveryOrderClient {
  /**
   * Fetch the current state of an order as an SDK `Order`.  Returns `null`
   * when the order is not found.  Should throw a typed error (e.g.
   * CoordinatorNetworkError) on transport failures so the caller can
   * distinguish "not found" from "unreachable".
   */
  getOrder(orderId: string): Promise<Order | null>;
}

// ── Core decision function ───────────────────────────────────────────────────

/**
 * Inspect `orderId` via `client` and return the action the caller should take.
 *
 * @param client       Injected coordinator client (or mock).
 * @param orderId      Public order ID returned when the order was announced.
 * @param nowMs        Current wall-clock time in milliseconds.  Defaults to
 *                     `Date.now()`.  Pass a fixed value in tests.
 *
 * @returns A `RecoveryAction` describing what the caller should do next.
 *          The caller is responsible for constructing and signing any
 *          transaction; this function never does so.
 */
export async function decideRecoveryAction(
  client: RecoveryOrderClient,
  orderId: string,
  nowMs: number = Date.now()
): Promise<RecoveryAction> {
  const order = await client.getOrder(orderId);

  if (order === null) {
    // Cannot determine state — treat as insufficient information.
    return { action: "wait", reason: "insufficient_state" };
  }

  // Terminal states: completed, refunded, failed, cancelled, abandoned.
  // Nothing to recover; funds have already moved or were never at risk.
  if (isTerminal(order.status)) {
    return { action: "none", reason: "already_terminal", status: order.status };
  }

  // If the secret was revealed and the destination timelock has not passed,
  // the user can still claim on the destination chain.
  if (order.status === "secret_revealed" || order.status === "dst_locked") {
    const dstTimelock = order.dst.timelock;
    const dstOrderId = order.dst.orderId;
    const preimage = order.preimage; // top-level on the SDK Order type

    if (
      preimage !== null &&
      dstOrderId !== null &&
      dstOrderId !== undefined &&
      dstTimelock !== null &&
      dstTimelock !== undefined &&
      nowMs < dstTimelock * 1_000
    ) {
      // Return the preimage to the caller — NEVER log it here.
      return {
        action: "claim",
        chain: order.dst.chain,
        onChainOrderId: dstOrderId,
        preimage,
      };
    }
  }

  // Check whether the source leg timelock has expired.
  const srcTimelock = order.src.timelock;
  const srcOrderId = order.src.orderId;

  if (
    srcTimelock !== null &&
    srcTimelock !== undefined &&
    srcOrderId !== null &&
    srcOrderId !== undefined
  ) {
    if (nowMs > srcTimelock * 1_000) {
      // Source timelock has passed — the user can refund on the source chain.
      return {
        action: "refund",
        chain: order.src.chain,
        onChainOrderId: srcOrderId,
        timelockExpiredAtMs: srcTimelock * 1_000,
      };
    } else {
      // Funds are locked but the timelock is still active.
      return {
        action: "wait",
        reason: "timelock_active",
        waitUntilMs: srcTimelock * 1_000,
      };
    }
  }

  // Not enough state to decide (e.g. announced but no on-chain lock yet).
  return { action: "wait", reason: "insufficient_state" };
}

// ── Utilities ────────────────────────────────────────────────────────────────

/**
 * Describe a RecoveryAction in plain English for display in a UI or log.
 *
 * The preimage from a `claim` action is intentionally omitted from the
 * description; pass it to your signer directly.
 */
export function describeRecoveryAction(ra: RecoveryAction, nowMs: number = Date.now()): string {
  switch (ra.action) {
    case "none":
      return `Order is already ${ra.status} — no action needed.`;
    case "wait":
      if (ra.reason === "timelock_active") {
        const remaining = Math.ceil((ra.waitUntilMs - nowMs) / 1_000);
        return `Funds are locked. Refund eligible in ~${remaining}s (at ${new Date(ra.waitUntilMs).toISOString()}).`;
      }
      return "Order state is not yet recoverable. Check back later.";
    case "refund":
      return (
        `Timelock expired on ${ra.chain}. ` +
        `Sign and submit a refund for on-chain order ${ra.onChainOrderId}.`
      );
    case "claim":
      return (
        `Secret revealed. Sign and submit a claim on ${ra.chain} ` +
        `for on-chain order ${ra.onChainOrderId}. ` +
        `(Preimage available — do not log it.)`
      );
  }
}

/**
 * Returns the next possible order statuses from the current one, useful for
 * building UI state diagrams or progress indicators.
 */
export function possibleNextStatuses(status: OrderStatus): OrderStatus[] {
  return nextStatesOf(status);
}

// ── Mock client for tests and local development ──────────────────────────────

/**
 * A minimal in-memory client whose order map can be populated in tests or
 * local dev scripts.  It never makes network calls.
 *
 * Usage:
 *   const client = new MockRecoveryClient();
 *   client.setOrder(myOrder);
 *   const action = await decideRecoveryAction(client, myOrder.publicId);
 */
export class MockRecoveryClient implements RecoveryOrderClient {
  private readonly orders = new Map<string, Order>();

  setOrder(order: Order): void {
    this.orders.set(order.publicId, order);
  }

  async getOrder(orderId: string): Promise<Order | null> {
    return this.orders.get(orderId) ?? null;
  }
}
