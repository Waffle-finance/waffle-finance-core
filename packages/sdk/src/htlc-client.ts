/**
 * Shared HTLC client interface and error types.
 *
 * All three chain clients (Ethereum, Soroban, Solana) implement this interface
 * so that multi-chain orchestration code can work with any client identically.
 *
 * Design goals
 * ─────────────
 * • createOrder  — locks funds on-chain and returns a normalised result
 * • claimOrder   — reveals the preimage and claims locked funds
 * • refundOrder  — returns funds after timelock expiry
 *
 * Each method always:
 *   - Returns a plain object (never throws for "expected" failures like
 *     insufficient balance — those are wrapped in HTLCError)
 *   - Includes a `txId` string (tx hash on EVM, Stellar tx hash, Solana sig)
 *   - Includes an `orderId` string (uint256 decimal on EVM, PDA base-58 on
 *     Solana, bigint-stringified on Soroban)
 *
 * The chain-specific clients retain their full type-safe APIs. This interface
 * is an additional normalisation layer for code that needs to work
 * chain-agnostically (e.g. the coordinator relayer, integration tests,
 * future route-abstraction layer).
 */

// ── Shared result types ─────────────────────────────────────────────────────

/** Result returned by any normalised createOrder call. */
export interface HTLCCreateResult {
  /** Chain transaction identifier (tx hash or signature). */
  txId: string;
  /**
   * Canonical order id for the chain.
   * - Ethereum: decimal string of the uint256 orderId returned by the contract
   * - Soroban:  the submitted transaction hash (Soroban orders are keyed by hashlock)
   * - Solana:   base-58 PDA address
   */
  orderId: string;
}

/** Result returned by any normalised claimOrder or refundOrder call. */
export interface HTLCTxResult {
  /** Chain transaction identifier. */
  txId: string;
}

// ── Error types ─────────────────────────────────────────────────────────────

/**
 * Submission metadata attached to HTLCErrors thrown by the Soroban
 * orchestration layer. Absent for errors from other adapters.
 */
export interface HTLCSubmissionMeta {
  /** Total number of submission attempts made before the error. */
  attempts: number;
  /** Base fees (stroops) used in each fee-bump attempt, in order. */
  feeBumpHistory: number[];
  /** Hash of the last submitted transaction, if any. */
  lastHash?: string;
}

/**
 * Stable, chain-agnostic error codes published by all SDK adapters.
 *
 * Identical failure classes map to the same code across Ethereum, Soroban and
 * Solana wherever the semantics match. Codes are stable API: do not rename or
 * remove them without a migration note.
 */
export type HTLCErrorCode =
  /** The signer/wallet rejected the transaction or is unavailable. */
  | "wallet_unavailable"
  /** The signer/wallet explicitly rejected (denied) the transaction request. */
  | "wallet_rejected"
  /** The RPC/node timed out or was unreachable before submission. */
  | "rpc_timeout"
  /** The on-chain simulation rejected the call (e.g. insufficient allowance). */
  | "simulation_failed"
  /** The transaction was submitted but the chain rejected it. */
  | "tx_rejected"
  /**
   * The transaction was submitted but its outcome is unconfirmed (e.g. dropped
   * from the mempool, confirmation timeout, or unknown status). Callers MUST
   * perform a status lookup before retrying — resubmission may double-spend.
   */
  | "tx_unconfirmed"
  /** The order does not exist or has already been settled. */
  | "order_not_found"
  /** The timelock has not yet expired; refund is premature. */
  | "timelock_not_expired"
  /** The preimage does not match the hashlock. */
  | "invalid_preimage"
  /** Client is in simulation/placeholder mode — no real on-chain call made. */
  | "simulation_mode"
  /**
   * ERC20 token allowance is below the order amount.
   * Callers must call `token.approve(escrowAddress, amount)` before creating
   * an ERC20 order. On Soroban and Solana this code is not used; the token
   * model handles authorization differently.
   */
  | "insufficient_allowance"
  /**
   * The caller is not registered as an active resolver in the ResolverRegistry.
   * Only relevant when the escrow contract has a non-zero resolver registry set.
   * Callers must stake and register in the registry before creating orders.
   */
  | "resolver_not_authorised"
  /**
   * The safety deposit provided is below the contract's minimum.
   * Increase `safetyDeposit` to at least `minSafetyDeposit`.
   */
  | "safety_deposit_too_small"
  /** The operation is not supported by this chain adapter. */
  | "unsupported_operation"
  /** Any other chain-level error. */
  | "chain_error";

/**
 * Retryability contract for `HTLCErrorCode`.
 *
 * - `retry_safe`             — the operation definitely did not take effect;
 *                              retrying with the same parameters is safe.
 * - `requires_status_lookup` — the outcome is ambiguous (e.g. submitted but
 *                              unconfirmed); callers must query on-chain
 *                              status before deciding whether to retry.
 * - `terminal_user_error`    — permanent failure; do not retry without
 *                              changing inputs or state.
 */
export type HTLCRetryability =
  | "retry_safe"
  | "requires_status_lookup"
  | "terminal_user_error";

/** Canonical retryability classification for every stable error code. */
export const HTLC_ERROR_RETRYABILITY: Readonly<Record<HTLCErrorCode, HTLCRetryability>> = {
  wallet_unavailable: "retry_safe",
  wallet_rejected: "terminal_user_error",
  rpc_timeout: "retry_safe",
  simulation_failed: "terminal_user_error",
  tx_rejected: "terminal_user_error",
  tx_unconfirmed: "requires_status_lookup",
  order_not_found: "terminal_user_error",
  timelock_not_expired: "terminal_user_error",
  invalid_preimage: "terminal_user_error",
  simulation_mode: "terminal_user_error",
  insufficient_allowance: "terminal_user_error",
  resolver_not_authorised: "terminal_user_error",
  safety_deposit_too_small: "terminal_user_error",
  unsupported_operation: "terminal_user_error",
  chain_error: "requires_status_lookup",
};

/** Return the canonical retryability classification for an error code. */
export function getHTLCRetryability(code: HTLCErrorCode): HTLCRetryability {
  return HTLC_ERROR_RETRYABILITY[code];
}

/**
 * Normalised error thrown by all chain-client methods when an expected failure
 * occurs.  Unexpected errors (programmer mistakes, null-deref, etc.) are still
 * plain `Error` instances.
 *
 * `retryable` is a hint for callers:
 *   - `true`  → transient (RPC timeout, wallet unavailable) — safe to retry
 *   - `false` → permanent or ambiguous — do not retry blindly
 *
 * For ambiguous outcomes (`tx_unconfirmed`, `chain_error`) `retryable` is
 * `false`; callers must consult `retryability` / `getHTLCRetryability(code)`
 * and perform a status lookup before retrying.
 */
export class HTLCError extends Error {
  public readonly code: HTLCErrorCode;
  public readonly retryable: boolean;
  /** Canonical retryability classification for `code`. */
  public readonly retryability: HTLCRetryability;
  /** Optional lower-level cause (chain SDK error, network error, etc.). */
  public readonly cause?: unknown;
  /** Orchestration metadata — populated by the Soroban orchestration layer. */
  public readonly submissionMeta?: HTLCSubmissionMeta;

  constructor(opts: {
    code: HTLCErrorCode;
    message: string;
    retryable?: boolean;
    cause?: unknown;
    submissionMeta?: HTLCSubmissionMeta;
  }) {
    super(opts.message);
    this.name = "HTLCError";
    this.code = opts.code;
    this.retryability = getHTLCRetryability(opts.code);
    this.retryable = opts.retryable ?? this.retryability === "retry_safe";
    this.cause = opts.cause;
    this.submissionMeta = opts.submissionMeta;
  }
}

// ── Shared interface ────────────────────────────────────────────────────────

/**
 * Normalised HTLC client interface implemented by all chain adapters.
 *
 * All methods may throw `HTLCError` for expected failures. Implementations
 * should wrap chain-specific errors into `HTLCError` before propagating.
 *
 * Generic type parameters let each adapter type its chain-specific signer
 * without losing type safety at the call site.
 *
 * @typeParam TCreateInput  — chain-specific create order input
 * @typeParam TSigner       — chain-specific signer (wallet client, callback, etc.)
 */
export interface IHTLCClient<TCreateInput = unknown, TSigner = unknown> {
  /**
   * Lock funds on-chain for an HTLC swap.
   *
   * @throws {HTLCError} with stable codes `wallet_unavailable`,
   *   `wallet_rejected`, `rpc_timeout`, `simulation_failed`, `tx_rejected`,
   *   `tx_unconfirmed`, `insufficient_allowance`, `resolver_not_authorised`,
   *   `safety_deposit_too_small`, `unsupported_operation`, or `chain_error`.
   *   See `HTLC_ERROR_RETRYABILITY` for the retryability contract: only
   *   `retry_safe` codes may be retried blindly; `requires_status_lookup`
   *   codes (including `tx_unconfirmed`) require an on-chain status check.
   */
  createOrder(input: TCreateInput, signer?: TSigner): Promise<HTLCCreateResult>;

  /**
   * Reveal the preimage on-chain to claim locked funds.
   *
   * Claim is only valid strictly before the timelock deadline:
   * `block.timestamp < timelock`. At exactly the deadline (`block.timestamp ==
   * timelock`) the order is no longer claimable and the claim reverts.
   *
   * @param orderId   Chain-canonical order identifier.
   * @param preimage  0x-prefixed 32-byte hex string.
   * @param signer    Chain-specific signer (omit for EVM clients that
   *                  already hold a walletClient).
   *
   * @throws {HTLCError} with stable codes `invalid_preimage`,
   *   `order_not_found`, `wallet_rejected`, `rpc_timeout`, `tx_rejected`,
   *   `tx_unconfirmed`, `unsupported_operation`, or `chain_error`.
   *   See `HTLC_ERROR_RETRYABILITY` for the retryability contract.
   */
  claimOrder(orderId: string, preimage: `0x${string}`, signer?: TSigner): Promise<HTLCTxResult>;

  /**
   * Return locked funds to the sender after the timelock has expired.
   *
   * Refund is only valid strictly after the timelock deadline:
   * `block.timestamp > timelock`. At exactly the deadline (`block.timestamp ==
   * timelock`) the order is still claimable and the refund reverts with
   * `timelock_not_expired`. Because claim requires `block.timestamp < timelock`
   * and refund requires `block.timestamp > timelock`, a claim and a refund can
   * never both settle the same order at the same timestamp.
   *
   * @param orderId  Chain-canonical order identifier.
   * @param signer   Chain-specific signer (omit for EVM clients).
   *
   * @throws {HTLCError} with stable codes `timelock_not_expired`,
   *   `order_not_found`, `wallet_rejected`, `rpc_timeout`, `tx_rejected`,
   *   `tx_unconfirmed`, `unsupported_operation`, or `chain_error`.
   *   See `HTLC_ERROR_RETRYABILITY` for the retryability contract.
   */
  refundOrder(orderId: string, signer?: TSigner): Promise<HTLCTxResult>;
}
