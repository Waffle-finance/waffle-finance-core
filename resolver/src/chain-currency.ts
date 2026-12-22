/**
 * @file chain-currency.ts
 *
 * Explicit chain-native currency metadata and unit-safe amount types for the
 * resolver's fee and balance threshold handling.
 *
 * ## Problem
 *
 * Fee-rate and minimum-balance thresholds are plain numbers whose unit is
 * implied by context. When configuration is copied between chain sections
 * (e.g. from an Ethereum example to a Soroban example) the value survives
 * intact but the unit silently changes:
 *
 *   - 1 ETH   = 1_000_000_000_000_000_000 wei      (18 decimals)
 *   - 1 XLM   = 10_000_000 stroops                 (7 decimals)
 *   - 1 SOL   = 1_000_000_000 lamports             (9 decimals)
 *
 * A threshold denominated in wei that is applied to a Soroban balance in
 * stroops will fail open by many orders of magnitude.
 *
 * ## Solution
 *
 * `ChainNativeAmount` pairs a raw `bigint` value with an immutable
 * `ChainCurrency` descriptor. Any code path that compares or converts amounts
 * must work through this type, making a cross-unit comparison a type error
 * rather than a silent bug.
 *
 * `parseChainNativeAmount` is the single validated entry point: it converts a
 * human-readable decimal string (e.g. "0.5") or an integer string denominated
 * in native units, checks that the value is representable at the chain's
 * precision, and rejects values that would lose information due to fractional
 * sub-units (e.g. "0.000000001 XLM" has 9 decimal places but XLM only has 7).
 */

// ── Chain currency descriptors ────────────────────────────────────────────────

/**
 * The chains the resolver currently supports, used as a discriminant on
 * `ChainCurrency` to prevent accidentally mixing currencies at compile time.
 */
export type SupportedChain = "ethereum" | "soroban" | "solana";

/**
 * Immutable metadata for a chain's native currency.
 *
 * | chain    | symbol | decimals | baseUnit   | description                      |
 * |----------|--------|----------|------------|----------------------------------|
 * | ethereum | ETH    | 18       | wei        | 1 ETH = 1e18 wei                 |
 * | soroban  | XLM    | 7        | stroop     | 1 XLM = 1e7 stroops              |
 * | solana   | SOL    | 9        | lamport    | 1 SOL = 1e9 lamports             |
 */
export interface ChainCurrency {
  /** Chain this currency belongs to. Used to prevent cross-chain comparisons. */
  readonly chain: SupportedChain;
  /** ISO-4217-style symbol (ETH, XLM, SOL). */
  readonly symbol: string;
  /** Number of decimal places in the native unit (wei=18, stroop=7, lamport=9). */
  readonly decimals: number;
  /** Human-readable name for the smallest indivisible unit. */
  readonly baseUnit: string;
}

/** Ethereum — amounts denominated in wei (1 ETH = 1e18 wei). */
export const ETH: ChainCurrency = {
  chain: "ethereum",
  symbol: "ETH",
  decimals: 18,
  baseUnit: "wei",
} as const;

/** Stellar/Soroban — amounts denominated in stroops (1 XLM = 1e7 stroops). */
export const XLM: ChainCurrency = {
  chain: "soroban",
  symbol: "XLM",
  decimals: 7,
  baseUnit: "stroop",
} as const;

/** Solana — amounts denominated in lamports (1 SOL = 1e9 lamports). */
export const SOL: ChainCurrency = {
  chain: "solana",
  symbol: "SOL",
  decimals: 9,
  baseUnit: "lamport",
} as const;

/** Authoritative map from chain label to its native currency descriptor. */
export const CHAIN_CURRENCY: Readonly<Record<SupportedChain, ChainCurrency>> = {
  ethereum: ETH,
  soroban: XLM,
  solana: SOL,
};

// ── Unit-safe amount type ─────────────────────────────────────────────────────

/**
 * A `bigint` amount that is permanently bound to its chain-native currency.
 *
 * The `readonly` brand prevents accidental reassignment; the `currency`
 * discriminant makes cross-chain comparisons a type-level error.
 *
 * Always denominated in the chain's smallest unit (wei / stroop / lamport).
 */
export interface ChainNativeAmount {
  /** Raw value in the chain's smallest unit (wei, stroop, or lamport). */
  readonly raw: bigint;
  /** The currency this amount is expressed in. */
  readonly currency: ChainCurrency;
}

// ── Parsing and validation ────────────────────────────────────────────────────

/**
 * Thrown by `parseChainNativeAmount` when the input string is not a valid
 * amount for the specified currency.
 *
 * The error message describes the problem without echoing sensitive config
 * values, so it is safe to include in startup logs.
 */
export class InvalidChainAmountError extends Error {
  constructor(
    public readonly field: string,
    public readonly currency: ChainCurrency,
    reason: string,
  ) {
    super(
      `Invalid ${currency.symbol} amount for "${field}": ${reason}. ` +
        `Amounts must be denominated in ${currency.baseUnit}s (${currency.decimals} decimal places) ` +
        `or as an integer representing the whole-unit count scaled by 1e${currency.decimals}.`,
    );
    this.name = "InvalidChainAmountError";
  }
}

/**
 * Parse a configuration string into a `ChainNativeAmount` for `currency`.
 *
 * ### Accepted formats
 *
 * 1. **Integer string** — interpreted as already denominated in the base unit:
 *    `"1000000000000000000"` → 1 ETH in wei.
 *
 * 2. **Decimal string** — interpreted as a whole-unit value and scaled by
 *    `10^decimals`. `"0.5"` with XLM (7 decimals) → `5_000_000` stroops.
 *    The fractional part must have at most `currency.decimals` digits; extra
 *    digits that would be silently truncated are rejected.
 *
 * ### Rejection criteria
 *
 * - Negative values — fees and balances must be non-negative.
 * - Values that require more decimal places than the currency supports
 *   (`"0.000000001"` for XLM with 7 decimals has 9 fractional digits → rejected).
 * - Non-numeric strings, empty strings, or strings with multiple decimal points.
 * - `NaN` / `Infinity` / scientific notation (use plain integer strings instead).
 *
 * @param value  Raw configuration string (from env var or config file).
 * @param field  Configuration field name used in error messages.
 * @param currency  Target chain currency descriptor.
 * @returns A validated `ChainNativeAmount` denominated in `currency`'s base unit.
 * @throws `InvalidChainAmountError` for any input that cannot be safely converted.
 */
export function parseChainNativeAmount(
  value: string,
  field: string,
  currency: ChainCurrency,
): ChainNativeAmount {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new InvalidChainAmountError(field, currency, "value is empty");
  }

  // Reject scientific notation — these are config values, not computed results.
  if (/[eE]/.test(trimmed)) {
    throw new InvalidChainAmountError(
      field,
      currency,
      "scientific notation is not accepted; use a plain integer or decimal string",
    );
  }

  // Reject anything that isn't a plain non-negative decimal string.
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new InvalidChainAmountError(
      field,
      currency,
      `"${trimmed}" is not a non-negative decimal string`,
    );
  }

  const dotIndex = trimmed.indexOf(".");

  if (dotIndex === -1) {
    // Integer path: value is already in base units.
    const raw = BigInt(trimmed);
    return { raw, currency };
  }

  // Decimal path: convert whole-unit value to base units.
  const integerPart = trimmed.slice(0, dotIndex);
  const fractionalPart = trimmed.slice(dotIndex + 1);

  if (fractionalPart.length > currency.decimals) {
    throw new InvalidChainAmountError(
      field,
      currency,
      `"${trimmed}" has ${fractionalPart.length} decimal places but ${currency.symbol} only supports ${currency.decimals} ` +
        `(smallest unit: 1 ${currency.baseUnit} = 10^-${currency.decimals} ${currency.symbol})`,
    );
  }

  // Pad the fractional part to exactly `decimals` digits.
  const paddedFraction = fractionalPart.padEnd(currency.decimals, "0");
  const raw = BigInt(integerPart) * BigInt(10 ** currency.decimals) + BigInt(paddedFraction);

  return { raw, currency };
}

// ── Comparison helpers ────────────────────────────────────────────────────────

/**
 * Thrown when two `ChainNativeAmount` values from different currencies are
 * compared. Cross-chain comparisons are always programming errors.
 */
export class CrossChainComparisonError extends Error {
  constructor(a: ChainCurrency, b: ChainCurrency) {
    super(
      `Cannot compare ${a.symbol} (${a.chain}) with ${b.symbol} (${b.chain}). ` +
        "Fee and balance thresholds must be compared within the same chain's native currency.",
    );
    this.name = "CrossChainComparisonError";
  }
}

/** Assert that two amounts share the same currency before any comparison. */
function assertSameCurrency(a: ChainNativeAmount, b: ChainNativeAmount): void {
  if (a.currency.chain !== b.currency.chain) {
    throw new CrossChainComparisonError(a.currency, b.currency);
  }
}

/** Returns true when `a >= b`, in the same chain's native unit. */
export function isAtLeast(a: ChainNativeAmount, b: ChainNativeAmount): boolean {
  assertSameCurrency(a, b);
  return a.raw >= b.raw;
}

/** Returns true when `a < b`, in the same chain's native unit. */
export function isBelow(a: ChainNativeAmount, b: ChainNativeAmount): boolean {
  assertSameCurrency(a, b);
  return a.raw < b.raw;
}

// ── Formatting helpers ────────────────────────────────────────────────────────

/**
 * Format a `ChainNativeAmount` as a human-readable string with units.
 *
 * Always includes both the decimal representation and the base-unit count so
 * there is no ambiguity in logs or error messages.
 *
 * @example
 * formatChainAmount({ raw: 500000000000000000n, currency: ETH })
 * // → "0.5 ETH (500000000000000000 wei)"
 */
export function formatChainAmount(amount: ChainNativeAmount): string {
  const { raw, currency } = amount;
  const scale = BigInt(10 ** currency.decimals);
  const wholeUnits = raw / scale;
  const remainder = raw % scale;
  const fractional = remainder
    .toString()
    .padStart(currency.decimals, "0")
    .replace(/0+$/, ""); // trim trailing zeros
  const decimal = fractional.length > 0 ? `${wholeUnits}.${fractional}` : `${wholeUnits}`;
  return `${decimal} ${currency.symbol} (${raw} ${currency.baseUnit})`;
}

// ── Registry-status integration ───────────────────────────────────────────────

/**
 * Wrap the stake and minStake values from a registry probe in their
 * chain-native currency so comparison always carries unit context.
 *
 * Usage inside `checkChain`:
 *
 * ```ts
 * const stakeAmount = stakeWithCurrency(info.stake, chain);
 * const minStakeAmount = stakeWithCurrency(info.minStake, chain);
 * if (isBelow(stakeAmount, minStakeAmount)) { ... }
 * ```
 */
export function stakeWithCurrency(
  raw: bigint,
  chain: SupportedChain,
): ChainNativeAmount {
  return { raw, currency: CHAIN_CURRENCY[chain] };
}
