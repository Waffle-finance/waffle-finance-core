/**
 * Example: the error/response model.
 *
 * Every SDK surface that touches the network throws a typed error you can
 * discriminate with `instanceof` instead of parsing strings:
 *
 *  - Coordinator calls (CoordinatorClient, HistoryClient, OrderSubscriber)
 *    throw subclasses of `CoordinatorError` (see @wafflefinance/sdk/coordinator).
 *  - Chain client calls (EthereumHTLCAdapter, SorobanHTLCAdapter,
 *    SolanaHTLCAdapter, and the underlying *HTLCClient classes) throw
 *    `HTLCError` (see @wafflefinance/sdk/htlc-client) for expected failures.
 *  - Asset resolution helpers throw `UnsupportedAssetError` (see
 *    @wafflefinance/sdk/assets) when an asset has no mapping for the
 *    requested direction/network.
 *
 * `packages/sdk/test/examples.test.ts` drives this classifier against one
 * instance of every error subclass so a renamed/removed error class fails
 * CI instead of silently going stale in this example.
 */

import {
  CoordinatorError,
  CoordinatorApiError,
  CoordinatorNetworkError,
  CoordinatorParseError,
  CoordinatorValidationError,
} from "../src/coordinator/index.js";
import { HTLCError } from "../src/htlc-client.js";
import { UnsupportedAssetError } from "../src/assets/index.js";

export type ErrorCategory =
  | "invalid_request" // never sent — fix the caller's input
  | "rejected_by_coordinator" // sent, coordinator said no
  | "network_or_parse" // sent, transport/parse failure — safe to retry
  | "chain_operation_failed" // on-chain create/claim/refund failure
  | "unsupported_asset" // no mapping for this asset on this direction/network
  | "unknown";

/**
 * Stable `HTLCError.code` values published by the Ethereum, Soroban, and
 * Solana adapters. Identical failure classes map to the same code across
 * chains so applications can branch on `err.code` without chain-specific
 * string parsing.
 */
export const STABLE_HTLC_ERROR_CODES = {
  /** Wallet/provider rejected the request before it was submitted. */
  USER_REJECTED: "USER_REJECTED",
  /** RPC/transport timed out; the request may or may not have been submitted. */
  RPC_TIMEOUT: "RPC_TIMEOUT",
  /** Contract call reverted / simulation failed; nothing was committed. */
  CONTRACT_REJECTED: "CONTRACT_REJECTED",
  /** Transaction was submitted but is not yet confirmed. */
  SUBMITTED_UNCONFIRMED: "SUBMITTED_UNCONFIRMED",
} as const;

export type StableHtlcErrorCode =
  (typeof STABLE_HTLC_ERROR_CODES)[keyof typeof STABLE_HTLC_ERROR_CODES];

/**
 * Retryability contract for `HTLCError` codes:
 *
 *  - "retry_safe": the operation definitely did not commit; retrying the same
 *    call is safe.
 *  - "requires_status_lookup": the outcome is ambiguous (e.g. a timeout or a
 *    submitted-but-unconfirmed transaction). Callers MUST query the chain
 *    status (e.g. `getTransactionStatus` / `getHtlc`) before retrying, because
 *    a blind retry can double-submit an operation.
 *  - "terminal_user_error": retrying will not help; surface the error to the
 *    user and require a change in input or wallet state.
 */
export type Retryability = "retry_safe" | "requires_status_lookup" | "terminal_user_error";

export const HTLC_ERROR_RETRYABILITY: Record<StableHtlcErrorCode, Retryability> = {
  [STABLE_HTLC_ERROR_CODES.USER_REJECTED]: "terminal_user_error",
  [STABLE_HTLC_ERROR_CODES.RPC_TIMEOUT]: "requires_status_lookup",
  [STABLE_HTLC_ERROR_CODES.CONTRACT_REJECTED]: "terminal_user_error",
  [STABLE_HTLC_ERROR_CODES.SUBMITTED_UNCONFIRMED]: "requires_status_lookup",
};

/** Classify an `HTLCError` code into its documented retryability contract. */
export function getHtlcRetryability(code: string): Retryability {
  return (
    HTLC_ERROR_RETRYABILITY[code as StableHtlcErrorCode] ?? "requires_status_lookup"
  );
}

/**
 * Classify any error thrown by the SDK into a category a UI can branch on
 * (e.g. show a form error vs. a "try again" toast vs. an unexpected-error
 * report).
 */
export function classifySdkError(err: unknown): ErrorCategory {
  // Order matters: check the most specific subclasses before the base class.
  if (err instanceof CoordinatorValidationError) return "invalid_request";
  if (err instanceof CoordinatorApiError) return "rejected_by_coordinator";
  if (err instanceof CoordinatorNetworkError || err instanceof CoordinatorParseError) {
    return "network_or_parse";
  }
  if (err instanceof CoordinatorError) return "unknown"; // future subclass we don't special-case yet
  if (err instanceof HTLCError) return "chain_operation_failed";
  if (err instanceof UnsupportedAssetError) return "unsupported_asset";
  return "unknown";
}

/**
 * Whether the caller should retry the same request without changes.
 *
 * Note: for `HTLCError`, this only returns `true` when the error is explicitly
 * marked retryable AND its code is not an ambiguous outcome. Errors such as
 * `SUBMITTED_UNCONFIRMED` or `RPC_TIMEOUT` require a status lookup first — see
 * `getHtlcRetryability` and `handleHtlcError` below.
 */
export function isRetryable(err: unknown): boolean {
  if (err instanceof CoordinatorApiError) return err.retryable;
  if (err instanceof CoordinatorNetworkError) return true;
  if (err instanceof HTLCError) {
    return err.retryable && getHtlcRetryability(err.code) === "retry_safe";
  }
  return false;
}

/**
 * Example handler demonstrating the retryability contract for chain errors.
 *
 * Ambiguous outcomes (timeouts, submitted-but-unconfirmed transactions) must
 * trigger a status lookup before any retry so an operation is never
 * double-submitted.
 */
export async function handleHtlcError(
  err: unknown,
  lookupStatus: (code: string) => Promise<"confirmed" | "failed" | "not_found">,
): Promise<"retry" | "surface_to_user" | "already_confirmed"> {
  if (!(err instanceof HTLCError)) throw err;

  switch (getHtlcRetryability(err.code)) {
    case "retry_safe":
      return "retry";
    case "terminal_user_error":
      return "surface_to_user";
    case "requires_status_lookup": {
      // Never retry blindly: confirm the on-chain outcome first.
      const status = await lookupStatus(err.code);
      if (status === "confirmed") return "already_confirmed";
      if (status === "not_found") return "retry";
      return "surface_to_user";
    }
  }
}
