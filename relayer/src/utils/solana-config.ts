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
 * The only token program supported for Solana settlement.  Tokens owned by
 * any other program (e.g. Token-2022 extensions) are rejected up front.
 */
export const SUPPORTED_SOLANA_TOKEN_PROGRAM_ID =
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as const;

/** Token program IDs that are explicitly unsupported for settlement. */
export const UNSUPPORTED_SOLANA_TOKEN_PROGRAM_IDS = [
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
] as const;

/**
 * Stable error codes emitted by the Solana HTLC program and mapped by the
 * SDK when token-program validation fails.  These values are part of the
 * public contract and must not be renumbered.
 */
export const SOLANA_TOKEN_ERROR_CODES = {
  /** Mint is not owned by the supported token program. */
  UNSUPPORTED_TOKEN_PROGRAM: "UNSUPPORTED_TOKEN_PROGRAM",
  /** Token account is not owned by the supported token program. */
  UNSUPPORTED_TOKEN_ACCOUNT_OWNER: "UNSUPPORTED_TOKEN_ACCOUNT_OWNER",
  /** Associated token account does not exist for the expected mint/authority. */
  MISSING_ASSOCIATED_TOKEN_ACCOUNT: "MISSING_ASSOCIATED_TOKEN_ACCOUNT",
  /** Token account mint does not match the order's expected mint. */
  MINT_MISMATCH: "MINT_MISMATCH",
  /** Token account authority does not match the expected owner/delegate. */
  AUTHORITY_MISMATCH: "AUTHORITY_MISMATCH",
} as const;

export type SolanaTokenErrorCode =
  (typeof SOLANA_TOKEN_ERROR_CODES)[keyof typeof SOLANA_TOKEN_ERROR_CODES];

/** Numeric program error codes corresponding to the stable error names. */
export const SOLANA_TOKEN_PROGRAM_ERROR_NUMBERS: Record<
  SolanaTokenErrorCode,
  number
> = {
  [SOLANA_TOKEN_ERROR_CODES.UNSUPPORTED_TOKEN_PROGRAM]: 6000,
  [SOLANA_TOKEN_ERROR_CODES.UNSUPPORTED_TOKEN_ACCOUNT_OWNER]: 6001,
  [SOLANA_TOKEN_ERROR_CODES.MISSING_ASSOCIATED_TOKEN_ACCOUNT]: 6002,
  [SOLANA_TOKEN_ERROR_CODES.MINT_MISMATCH]: 6003,
  [SOLANA_TOKEN_ERROR_CODES.AUTHORITY_MISMATCH]: 6004,
};

/**
 * Describes the supported token model for Solana settlement.
 *
 * - Mints must be owned by {@link SUPPORTED_SOLANA_TOKEN_PROGRAM_ID}.
 * - Token accounts must be owned by the same program.
 * - Token accounts must be associated token accounts derived from the
 *   expected mint and authority.
 * - The token account mint must equal the order's mint.
 */
export interface SolanaSupportedTokenModel {
  readonly tokenProgramId: typeof SUPPORTED_SOLANA_TOKEN_PROGRAM_ID;
  readonly unsupportedTokenProgramIds: readonly string[];
  readonly requiresAssociatedTokenAccount: true;
  readonly requiresMatchingMint: true;
  readonly errorCodes: typeof SOLANA_TOKEN_ERROR_CODES;
}

export const SOLANA_SUPPORTED_TOKEN_MODEL: SolanaSupportedTokenModel = {
  tokenProgramId: SUPPORTED_SOLANA_TOKEN_PROGRAM_ID,
  unsupportedTokenProgramIds: UNSUPPORTED_SOLANA_TOKEN_PROGRAM_IDS,
  requiresAssociatedTokenAccount: true,
  requiresMatchingMint: true,
  errorCodes: SOLANA_TOKEN_ERROR_CODES,
};

/** Returns true when the given token program ID is supported for settlement. */
export function isSupportedSolanaTokenProgram(programId: string): boolean {
  return programId === SUPPORTED_SOLANA_TOKEN_PROGRAM_ID;
}

/**
 * Validates a mint/token-account program combination against the supported
 * token model, returning the stable error code when unsupported or `null`
 * when the combination is acceptable.
 */
export function validateSolanaTokenProgramCombination(params: {
  mintProgramId?: string | null;
  tokenAccountProgramId?: string | null;
}): SolanaTokenErrorCode | null {
  const { mintProgramId, tokenAccountProgramId } = params;
  if (mintProgramId && !isSupportedSolanaTokenProgram(mintProgramId)) {
    return SOLANA_TOKEN_ERROR_CODES.UNSUPPORTED_TOKEN_PROGRAM;
  }
  if (
    tokenAccountProgramId &&
    !isSupportedSolanaTokenProgram(tokenAccountProgramId)
  ) {
    return SOLANA_TOKEN_ERROR_CODES.UNSUPPORTED_TOKEN_ACCOUNT_OWNER;
  }
  return null;
}

/**
 * Maps a numeric Solana program error code to its stable token error code,
 * or `null` when the number is not a token-program validation error.
 */
export function mapSolanaTokenProgramErrorNumber(
  errorNumber: number,
): SolanaTokenErrorCode | null {
  for (const [code, num] of Object.entries(
    SOLANA_TOKEN_PROGRAM_ERROR_NUMBERS,
  ) as [SolanaTokenErrorCode, number][]) {
    if (num === errorNumber) {
      return code;
    }
  }
  return null;
}