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
  /** The preimage does not match the hashlock, or has a malformed length. */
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
  /**
   * The caller is not authorised to perform this action on the contract
   * (e.g. Soroban `require_auth` failure, wrong sender/beneficiary).
   */
  | "unauthorized"
  /**
   * An order with the same hashlock/order id already exists on-chain.
   */
  | "duplicate_order"
  /**
   * The timelock has already expired; the order can no longer be claimed.
   */
  | "timelock_expired"
  /**
   * The contract rejected the call because of an incompatible schema or
   * argument encoding (e.g. Soroban `InvalidInput` / schema mismatch).
   */
  | "schema_mismatch"
  /** Any other chain-level error. */
  | "chain_error";

// ── Commitment policy ───────────────────────────────────────────────────────

/**
 * Commitment levels supported by Solana RPC clients.
 *
 * Irreversible cross-chain operations (create/claim/refund) must only be
 * treated as settled once the transaction reaches the configured commitment
 * level. The default for all irreversible operations is `finalized`.
 */
export type SolanaCommitment = "processed" | "confirmed" | "finalized";

/**
 * Default commitment level for irreversible Solana settlement operations.
 * A `confirmed`-only observation must never authorize irreversible
 * cross-chain processing.
 */
export const DEFAULT_SOLANA_COMMITMENT: SolanaCommitment = "finalized";

/**
 * Optional commitment configuration accepted by Solana create/claim/refund
 * inputs. When omitted, `DEFAULT_SOLANA_COMMITMENT` (`finalized`) is used.
 */
export interface SolanaCommitmentConfig {
  /** Commitment level required before the operation is treated as settled. */
  commitment?: SolanaCommitment;
}

// ── Preflight diagnostics ───────────────────────────────────────────────────

/**
 * Preflight diagnostics surfaced when a Solana transaction is validated
 * before broadcast. Callers can inspect these values to reject insufficient
 * rent before submitting a transaction.
 */
export interface HTLCPreflightMeta {
  /** Estimated rent (lamports) for the account(s) touched by the transaction. */
  estimatedRentLamports?: number;
  /** Actual serialized account size (bytes) used to derive the rent estimate. */
  accountSizeBytes?: number;
  /** Payer identity (base-58 public key) that will fund the account rent. */
  payer?: string;
  /** Payer balance (lamports) observed during preflight, if available. */
  payerBalanceLamports?: number;
  /** Whether the target account already exists / is initialized. */
  accountInitialized?: boolean;
  /** Commitment level required for the operation to be considered settled. */
  commitment?: SolanaCommitment;
}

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
  /** Preflight diagnostics — populated by Solana preflight validation. */
  public readonly preflightMeta?: HTLCPreflightMeta;

  constructor(opts: {
    code: HTLCErrorCode;
    message: string;
    retryable?: boolean;
    cause?: unknown;
    submissionMeta?: HTLCSubmissionMeta;
    preflightMeta?: HTLCPreflightMeta;
  }) {
    super(opts.message);
    this.name = "HTLCError";
    this.code = opts.code;
    this.retryability = getHTLCRetryability(opts.code);
    this.retryable = opts.retryable ?? this.retryability === "retry_safe";
    this.cause = opts.cause;
    this.submissionMeta = opts.submissionMeta;
    this.preflightMeta = opts.preflightMeta;
  }
}

// ── Soroban contract error mapping ──────────────────────────────────────────

/**
 * Stable machine-readable codes emitted by the Soroban HTLC contract.
 *
 * These are the contract's own error discriminants (see the contract's
 * `Error` enum). They are part of the public contract ABI: clients rely on
 * them to distinguish expected user rejections from infrastructure failures.
 *
 * Compatibility expectations
 * ──────────────────────────
 * • Codes are append-only. Never renumber or reuse an existing discriminant.
 * • Renaming a variant is a breaking change for clients that match on the
 *   numeric code; add a new variant and keep the old one deprecated instead.
 * • New variants must be added to `SOROBAN_ERROR_MAP` below so that they map
 *   to a stable `HTLCErrorCode`; unmapped codes fall through to `chain_error`
 *   with the raw diagnostic preserved in `cause`/message.
 */
export const SorobanContractError = {
  /** Caller is not authorised (require_auth / wrong sender). */
  Unauthorized: 1,
  /** An order with this hashlock already exists. */
  DuplicateOrder: 2,
  /** Preimage does not match the stored hashlock. */
  InvalidPreimage: 3,
  /** Refund attempted before the timelock expired. */
  TimelockNotExpired: 4,
  /** Claim attempted after the timelock expired. */
  TimelockExpired: 5,
  /** Order does not exist or has already been settled. */
  OrderNotFound: 6,
  /** Caller is not a registered resolver. */
  ResolverNotAuthorised: 7,
  /** Safety deposit below the contract minimum. */
  SafetyDepositTooSmall: 8,
  /** Argument encoding / schema mismatch. */
  SchemaMismatch: 9,
} as const;

export type SorobanContractErrorCode =
  (typeof SorobanContractError)[keyof typeof SorobanContractError];

/**
 * Table-driven mapping from Soroban contract error codes to SDK-level
 * `HTLCErrorCode` classifications.
 *
 * All expected user errors map to stable, non-retryable codes. Unknown codes
 * are intentionally absent: callers must treat them as `chain_error` and keep
 * the raw host diagnostic visible (never retryable).
 */
export const SOROBAN_ERROR_MAP: Readonly<
  Record<SorobanContractErrorCode, { code: HTLCErrorCode; retryable: boolean }>
> = {
  [SorobanContractError.Unauthorized]: { code: "unauthorized", retryable: false },
  [SorobanContractError.DuplicateOrder]: { code: "duplicate_order", retryable: false },
  [SorobanContractError.InvalidPreimage]: { code: "invalid_preimage", retryable: false },
  [SorobanContractError.TimelockNotExpired]: { code: "timelock_not_expired", retryable: false },
  [SorobanContractError.TimelockExpired]: { code: "timelock_expired", retryable: false },
  [SorobanContractError.OrderNotFound]: { code: "order_not_found", retryable: false },
  [SorobanContractError.ResolverNotAuthorised]: { code: "resolver_not_authorised", retryable: false },
  [SorobanContractError.SafetyDepositTooSmall]: { code: "safety_deposit_too_small", retryable: false },
  [SorobanContractError.SchemaMismatch]: { code: "schema_mismatch", retryable: false },
};

/**
 * Map a Soroban contract error code (or raw host diagnostic) to an
 * `HTLCError`.
 *
 * - Known contract codes map to their stable `HTLCErrorCode` (non-retryable).
 * - Unknown codes/diagnostics map to `chain_error` with `retryable: false`;
 *   the raw diagnostic is preserved in the message and `cause` so it remains
 *   visible to callers and is never incorrectly classified as retryable.
 */
export function mapSorobanError(
  contractCode: number | undefined,
  diagnostic: string,
  cause?: unknown,
): HTLCError {
  const mapped =
    contractCode !== undefined
      ? SOROBAN_ERROR_MAP[contractCode as SorobanContractErrorCode]
      : undefined;

  if (mapped) {
    return new HTLCError({
      code: mapped.code,
      message: diagnostic,
      retryable: mapped.retryable,
      cause,
    });
  }

  return new HTLCError({
    code: "chain_error",
    message: diagnostic,
    retryable: false,
    cause: cause ?? { contractCode, diagnostic },
  });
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
   * Solana implementations accept an optional `commitment` on the input
   * (see `SolanaCommitmentConfig`); it defaults to `finalized` so that a
   * `confirmed`-only observation cannot authorize irreversible processing.
   *
   * @throws {HTLCError} with code `wallet_unavailable`, `simulation_failed`,
   *   `insufficient_rent` (preflight), `commitment_not_finalized`, or `tx_rejected`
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
   * @throws {HTLCError} with code `invalid_preimage`, `order_not_found`,
   *   `commitment_not_finalized`, or `tx_rejected`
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
   * @throws {HTLCError} with code `timelock_not_expired`, `order_not_found`,
   *   `commitment_not_finalized`, or `tx_rejected`
   */
  refundOrder(orderId: string, signer?: TSigner): Promise<HTLCTxResult>;
}

// ── Solana order PDA derivation contract ────────────────────────────────────

/**
 * Length in bytes of a Solana HTLC hashlock / preimage.
 *
 * The Anchor program derives order PDAs from the raw 32-byte hashlock, so the
 * SDK must enforce the exact same fixed width before deriving or submitting.
 */
export const SOLANA_HASHLOCK_BYTES = 32;

/** Anchor seed prefix used for Solana HTLC order PDAs. */
export const SOLANA_ORDER_SEED_PREFIX = "order";

/**
 * Normalise a hashlock/preimage input into a fixed-width 32-byte array.
 *
 * Accepts a `0x`-prefixed hex string, a bare hex string, or a `Uint8Array`.
 * Throws `HTLCError` with code `invalid_preimage` when the input is not
 * exactly 32 bytes — this mirrors the Anchor program's seed-length check so
 * malformed inputs are rejected identically on both sides.
 */
export function normalizeSolanaHashlock(input: string | Uint8Array): Uint8Array {
  let bytes: Uint8Array;

  if (typeof input === "string") {
    const hex = input.startsWith("0x") || input.startsWith("0X") ? input.slice(2) : input;
    if (hex.length !== SOLANA_HASHLOCK_BYTES * 2 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new HTLCError({
        code: "invalid_preimage",
        message: `Solana hashlock must be exactly ${SOLANA_HASHLOCK_BYTES} bytes of hex`,
        retryable: false,
      });
    }
    bytes = new Uint8Array(SOLANA_HASHLOCK_BYTES);
    for (let i = 0; i < SOLANA_HASHLOCK_BYTES; i++) {
      bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
  } else if (input instanceof Uint8Array) {
    if (input.length !== SOLANA_HASHLOCK_BYTES) {
      throw new HTLCError({
        code: "invalid_preimage",
        message: `Solana hashlock must be exactly ${SOLANA_HASHLOCK_BYTES} bytes`,
        retryable: false,
      });
    }
    bytes = new Uint8Array(input);
  } else {
    throw new HTLCError({
      code: "invalid_preimage",
      message: "Solana hashlock must be a hex string or Uint8Array",
      retryable: false,
    });
  }

  return bytes;
}

/**
 * Build the ordered Anchor PDA seed list for a Solana HTLC order.
 *
 * The seed layout must match the Rust program exactly:
 *   `[SOLANA_ORDER_SEED_PREFIX, hashlock(32 bytes)]`
 *
 * Exposed so property tests can compare the SDK's seed derivation against the
 * Anchor program's derivation for the same shared vectors.
 */
export function solanaOrderSeeds(hashlock: string | Uint8Array): Uint8Array[] {
  const bytes = normalizeSolanaHashlock(hashlock);
  return [new TextEncoder().encode(SOLANA_ORDER_SEED_PREFIX), bytes];
}

/**
 * Derive the Solana HTLC order PDA for a hashlock.
 *
 * `findProgramAddress` is injected so this module stays free of a hard
 * `@solana/web3.js` dependency; callers pass the standard implementation.
 */
export function deriveSolanaOrderPda(
  hashlock: string | Uint8Array,
  programId: string,
  findProgramAddress: (seeds: Uint8Array[], programId: string) => [string, number],
): { address: string; bump: number; seeds: Uint8Array[] } {
  const seeds = solanaOrderSeeds(hashlock);
  const [address, bump] = findProgramAddress(seeds, programId);
  return { address, bump, seeds };
}
