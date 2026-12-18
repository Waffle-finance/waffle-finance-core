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

export type HTLCErrorCode =
  /** The signer/wallet rejected the transaction or is unavailable. */
  | "wallet_unavailable"
  /** The on-chain simulation rejected the call (e.g. insufficient allowance). */
  | "simulation_failed"
  /** The transaction was submitted but the chain rejected it. */
  | "tx_rejected"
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
  /** Any other chain-level error. */
  | "chain_error";

/**
 * Normalised error thrown by all chain-client methods when an expected failure
 * occurs.  Unexpected errors (programmer mistakes, null-deref, etc.) are still
 * plain `Error` instances.
 *
 * `retryable` is a hint for callers:
 *   - `true`  → transient (RPC timeout, nonce conflict) — safe to retry
 *   - `false` → permanent (order already claimed, wrong preimage) — do not retry
 */
export class HTLCError extends Error {
  public readonly code: HTLCErrorCode;
  public readonly retryable: boolean;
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
    this.retryable = opts.retryable ?? false;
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
   * @throws {HTLCError} with code `wallet_unavailable`, `simulation_failed`, or `tx_rejected`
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
   * @throws {HTLCError} with code `invalid_preimage`, `order_not_found`, or `tx_rejected`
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
   * @throws {HTLCError} with code `timelock_not_expired`, `order_not_found`, or `tx_rejected`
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
