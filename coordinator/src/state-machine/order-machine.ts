import type { OrderStatus } from "../persistence/orders-repo.js";
import { orderInvalidTransitions } from "../metrics.js";
import {
  ORDER_STATUS_TRANSITIONS,
  canTransition,
  isTerminal,
} from "@sdk/state-machine/order-transitions.js";

/**
 * Allowed transitions for an order's lifecycle.
 *
 * The state machine deliberately does NOT branch on direction
 * (eth->xlm vs xlm->eth) — both directions follow the same conceptual
 * stages:
 *
 *   announced
 *     └─ source side locked → src_locked
 *           └─ destination side locked by resolver → dst_locked
 *                 └─ preimage revealed on either side → secret_revealed
 *                       └─ both sides settled → completed
 *
 *   At any point an order can transition to `refunded` (timelock
 *   expired and the user/cleaner called refund) or `failed` (we
 *   detected a fatal condition we cannot recover from).
 *   `expired` is a soft state used by the UI to show "this order's
 *   timelock has passed without a refund yet".
 *   `cancelled` is set when an operator or user explicitly withdraws an
 *   announced-but-unlocked order.
 *   `abandoned` is set by the stale-cleanup service for announced orders
 *   that received no source-chain lock within the retention window.
 *
 * SINGLE SOURCE OF TRUTH: the transition table now lives in the shared SDK
 * module (`@sdk/state-machine/order-transitions.js`) and is re-exported here
 * so the coordinator and SDK can never drift apart. Parity is pinned by the
 * conformance suite (`test/status-conformance.test.ts`).
 */
export { ORDER_STATUS_TRANSITIONS, canTransition, isTerminal };

export class InvalidTransitionError extends Error {
  constructor(public readonly from: OrderStatus, public readonly to: OrderStatus) {
    super(`Invalid order transition: ${from} -> ${to}`);
  }
}

export function requireTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    // Track invalid transition attempts for observability — a non-zero
    // rate here indicates a bug in the listener or manual operator action.
    orderInvalidTransitions.inc({ from, to });
    throw new InvalidTransitionError(from, to);
  }
}
