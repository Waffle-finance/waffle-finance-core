/**
 * Re-exports the canonical Solana placeholder detection utilities from
 * the shared `@wafflefinance/config` package.
 *
 * All services (coordinator, relayer, resolver) should import from
 * `@wafflefinance/config` directly when possible.  This re-export exists
 * so existing relayer-internal imports (`./utils/solana-config`) continue
 * to work without changes.
 *
 * In addition to the placeholder helpers, this module exposes the
 * canonical Solana token model used by settlement: the supported token
 * program, the supported token-account ownership rules, and the stable
 * error codes returned when an unsupported mint/program combination is
 * rejected before any order state or token balance changes.
 */
export {
  SOLANA_PLACEHOLDER_VALUES,
  isSolanaPlaceholder,
  checkSolanaConfig,
  logSolanaStatus,
  type SolanaConfigStatus,
} from "@wafflefinance/config";

/**
 * Solana commitment levels, ordered from least to most final.
 *
 * - `processed`: observed by a single node, may be rolled back.
 * - `confirmed`: voted on by a supermajority of stake, still reversible.
 * - `finalized`: rooted and irreversible.
 */
export type SolanaCommitment = "processed" | "confirmed" | "finalized";

/**
 * Ordered list of commitment levels from least to most final.
 */
export const SOLANA_COMMITMENT_LEVELS: readonly SolanaCommitment[] = [
  "processed",
  "confirmed",
  "finalized",
] as const;

/**
 * Default commitment level used for irreversible settlement operations
 * (cross-chain releases, order finalization, etc.).
 */
export const DEFAULT_SOLANA_SETTLEMENT_COMMITMENT: SolanaCommitment = "finalized";

/**
 * Default commitment level used for read-only / observational queries
 * where provisional data is acceptable.
 */
export const DEFAULT_SOLANA_OBSERVATION_COMMITMENT: SolanaCommitment = "confirmed";

/**
 * Typed Solana commitment policy shared by the listener, relayer, and SDK
 * clients so that every component reads the same configured thresholds
 * instead of hardcoding commitment levels.
 */
export interface SolanaCommitmentPolicy {
  /** Commitment required before an observation may advance order state. */
  observation: SolanaCommitment;
  /** Commitment required before irreversible cross-chain settlement. */
  settlement: SolanaCommitment;
  /** Commitment required before a transaction is considered confirmed. */
  confirmation: SolanaCommitment;
}

/**
 * Default commitment policy. Irreversible settlement always requires
 * `finalized`; observations and confirmations default to `confirmed`.
 */
export const DEFAULT_SOLANA_COMMITMENT_POLICY: SolanaCommitmentPolicy = {
  observation: DEFAULT_SOLANA_OBSERVATION_COMMITMENT,
  settlement: DEFAULT_SOLANA_SETTLEMENT_COMMITMENT,
  confirmation: DEFAULT_SOLANA_OBSERVATION_COMMITMENT,
};

const COMMITMENT_RANK: Record<SolanaCommitment, number> = {
  processed: 0,
  confirmed: 1,
  finalized: 2,
};

/**
 * Returns true when `value` is a valid Solana commitment level.
 */
export function isSolanaCommitment(value: unknown): value is SolanaCommitment {
  return (
    typeof value === "string" &&
    (SOLANA_COMMITMENT_LEVELS as readonly string[]).includes(value)
  );
}

/**
 * Normalizes an arbitrary string into a Solana commitment level, falling
 * back to `fallback` when the value is missing or unrecognized.
 */
export function normalizeSolanaCommitment(
  value: unknown,
  fallback: SolanaCommitment = DEFAULT_SOLANA_SETTLEMENT_COMMITMENT,
): SolanaCommitment {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  return isSolanaCommitment(normalized) ? normalized : fallback;
}

/**
 * Returns true when `actual` is at least as final as `required`.
 */
export function meetsSolanaCommitment(
  actual: SolanaCommitment,
  required: SolanaCommitment,
): boolean {
  return COMMITMENT_RANK[actual] >= COMMITMENT_RANK[required];
}

/**
 * Resolves the effective commitment policy from environment variables,
 * falling back to the finalized-by-default policy.
 *
 * Recognized variables:
 * - `SOLANA_COMMITMENT_OBSERVATION`
 * - `SOLANA_COMMITMENT_CONFIRMATION`
 * - `SOLANA_COMMITMENT_SETTLEMENT`
 * - `SOLANA_COMMITMENT` (applies to observation/confirmation only)
 *
 * The settlement commitment can never be downgraded below `finalized`.
 */
export function resolveSolanaCommitmentPolicy(
  env: Record<string, string | undefined> = process.env,
): SolanaCommitmentPolicy {
  const shared = env.SOLANA_COMMITMENT;
  const observation = normalizeSolanaCommitment(
    env.SOLANA_COMMITMENT_OBSERVATION ?? shared,
    DEFAULT_SOLANA_COMMITMENT_POLICY.observation,
  );
  const confirmation = normalizeSolanaCommitment(
    env.SOLANA_COMMITMENT_CONFIRMATION ?? shared,
    DEFAULT_SOLANA_COMMITMENT_POLICY.confirmation,
  );
  const requestedSettlement = normalizeSolanaCommitment(
    env.SOLANA_COMMITMENT_SETTLEMENT,
    DEFAULT_SOLANA_COMMITMENT_POLICY.settlement,
  );
  const settlement = meetsSolanaCommitment(
    requestedSettlement,
    DEFAULT_SOLANA_SETTLEMENT_COMMITMENT,
  )
    ? requestedSettlement
    : DEFAULT_SOLANA_SETTLEMENT_COMMITMENT;

  return { observation, confirmation, settlement };
}

/**
 * Returns the commitment level required for irreversible settlement
 * operations. Always at least `finalized`.
 */
export function getSolanaSettlementCommitment(
  env: Record<string, string | undefined> = process.env,
): SolanaCommitment {
  return resolveSolanaCommitmentPolicy(env).settlement;
}

/**
 * Returns the commitment level required for observational queries.
 */
export function getSolanaObservationCommitment(
  env: Record<string, string | undefined> = process.env,
): SolanaCommitment {
  return resolveSolanaCommitmentPolicy(env).observation;
}

/**
 * Returns the commitment level required before treating a transaction as
 * confirmed.
 */
export function getSolanaConfirmationCommitment(
  env: Record<string, string | undefined> = process.env,
): SolanaCommitment {
  return resolveSolanaCommitmentPolicy(env).confirmation;
}

/**
 * Guards irreversible cross-chain processing: returns true only when the
 * observed commitment satisfies the configured settlement threshold.
 */
export function canAuthorizeSolanaSettlement(
  observed: SolanaCommitment,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return meetsSolanaCommitment(observed, getSolanaSettlementCommitment(env));
}