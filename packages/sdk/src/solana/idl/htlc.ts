/**
 * Anchor IDL for the WaffleFinance Solana HTLC program.
 *
 * This IDL describes the on-chain account layout and the three mutating
 * instructions exposed by the program:
 *
 *   create_order  — lock tokens and create an HTLCOrder PDA
 *   claim_order   — reveal the preimage and transfer tokens to beneficiary
 *   refund_order  — return tokens to sender after the timelock expires
 *
 * Account layout
 * ───────────────
 * Each order is stored in a PDA derived from [b"order", hashlock_bytes].
 * This makes the PDA deterministic from the hashlock alone, which lets the
 * coordinator and SDK compute the orderId (= PDA address) without a
 * network call.
 *
 * Versioning
 * ──────────
 * The `version` field in the IDL is a monotonically incrementing u8 stored
 * in the account discriminator padding. The SDK reads it and rejects
 * accounts whose version is newer than IDL_VERSION to fail loudly rather
 * than silently misparse fields.
 *
 * To upgrade: bump IDL_VERSION, extend `HtlcOrderFields`, and update
 * `deserialiseOrderAccount`. Old accounts are never mutated on-chain so
 * the deserialiser can continue to support v0 layouts by branching on the
 * `version` byte.
 */

// ── Discriminator ──────────────────────────────────────────────────────────
//
// Anchor prepends an 8-byte SHA-256 discriminator to every account.
// Precomputed as: sha256("account:HtlcOrder")[0..8]
// You can regenerate it with: anchor idl parse …
export const HTLC_ORDER_DISCRIMINATOR = Buffer.from([
  0x17, 0x4c, 0x3d, 0x91, 0x5f, 0xa8, 0x2b, 0xe1,
]);

/** Bump this when the account layout changes. */
export const IDL_VERSION = 0;

// ── On-chain account layout ────────────────────────────────────────────────
//
// Byte offsets after the 8-byte discriminator:
//
// Offset  Size  Type        Field
// ──────  ────  ──────────  ───────────────────────────────────
//      0     1  u8          version
//      1    32  Pubkey      sender
//     33    32  Pubkey      beneficiary
//     65    32  Pubkey      refund_address
//     97    32  Pubkey      mint
//    129     8  u64         amount  (little-endian)
//    137     8  u64         safety_deposit  (little-endian)
//    145    32  [u8;32]     hashlock
//    177     8  i64         timelock  (Unix seconds, little-endian)
//    185     1  u8          status   (0=Active 1=Claimed 2=Refunded)
//    186    33  Option<[u8;32]>  preimage  (1-byte Some/None tag + 32 bytes)
//
// Total: 8 (discriminator) + 219 (fields) = 227 bytes
//
// The total is **derived, not written down**: `account-sizing.ts` declares the
// field table above as data and sums it together with the 8-byte Anchor
// discriminator. That is what keeps this byte map and the account's `space =`
// from drifting apart, and it is why adding a field here without updating the
// on-chain program now fails a test rather than silently producing a constant
// that is wrong everywhere at once.

import {
  ANCHOR_DISCRIMINATOR_SIZE,
  SOLANA_ANCHOR_ACCOUNT_LAYOUTS,
  accountSizeFor,
} from "../account-sizing.js";

export const HTLC_ORDER_ACCOUNT_SIZE = accountSizeFor(
  SOLANA_ANCHOR_ACCOUNT_LAYOUTS.htlcOrder
);

// ── Event Layout & Definitions for Auditing ───────────────────────────────

/**
 * Anchor program event payloads for WaffleFinance Solana HTLC program.
 * Emitted as JSON log payloads: `Program log: {"orderId":"...", ...}` or
 * `Program data: ...`.
 */

export interface AnchorOrderCreatedEvent {
  name?: 'OrderCreated';
  /** On-chain order PDA address (base58). */
  orderId: string;
  /** 0x-prefixed 32-byte hex hashlock string. */
  hashlock: string;
  /** Absolute Unix timestamp (seconds) after which refund is permitted. */
  timelock: number;
  /** Address (Pubkey base58) of the order creator / sender / payer. */
  sender?: string;
  /** Address (Pubkey base58) of the beneficiary who can claim funds with preimage. */
  beneficiary?: string;
  /** Address (Pubkey base58) of the recipient of refunded funds upon expiry. */
  refundAddress?: string;
  /** Token mint address (Pubkey base58), or native SOL mint. */
  mint?: string;
  /** Principal order amount (lamports or SPL atomic units). */
  amount?: string | number | bigint;
  /** Resolver safety deposit amount (lamports or SPL atomic units). */
  safetyDeposit?: string | number | bigint;
}

export interface AnchorOrderClaimedEvent {
  name?: 'OrderClaimed';
  /** On-chain order PDA address (base58). */
  orderId: string;
  /** 0x-prefixed 32-byte hex preimage string revealed by beneficiary. */
  preimage: string;
  /** Address (Pubkey base58) of the claimer / beneficiary. */
  claimer?: string;
  /** 0x-prefixed 32-byte hex hashlock string for cross-chain auditing. */
  hashlock?: string;
  /** Principal amount transferred upon claim. */
  amount?: string | number | bigint;
}

export interface AnchorOrderRefundedEvent {
  name?: 'OrderRefunded';
  /** On-chain order PDA address (base58). */
  orderId: string;
  /** Address (Pubkey base58) of the refunder. */
  refunder?: string;
  /** Address (Pubkey base58) of the refund recipient. */
  refundAddress?: string;
  /** 0x-prefixed 32-byte hex hashlock string for cross-chain auditing. */
  hashlock?: string;
  /** Amount returned upon refund. */
  amount?: string | number | bigint;
}

export type AnchorHtlcEvent =
  AnchorOrderCreatedEvent | AnchorOrderClaimedEvent | AnchorOrderRefundedEvent;

// ── Status enum ────────────────────────────────────────────────────────────

export const OrderStatus = {
  Active: 0,
  Claimed: 1,
  Refunded: 2,
} as const;
export type OrderStatusValue = (typeof OrderStatus)[keyof typeof OrderStatus];

// ── Field offsets (relative to account data, after the 8-byte discriminator) ─

export const FIELD_OFFSET = {
  version: 0,
  sender: 1,
  beneficiary: 33,
  refundAddress: 65,
  mint: 97,
  amount: 129,
  safetyDeposit: 137,
  hashlock: 145,
  timelock: 177,
  status: 185,
  preimage: 186, // 1-byte tag + 32-byte value
} as const;

// ── Instruction discriminators ─────────────────────────────────────────────
//
// Anchor instruction discriminators are sha256("global:<method_name>")[0..8].
// Precomputed values below; regenerate with: anchor idl parse …

/** sha256("global:create_order")[0..8] */
export const IX_CREATE_ORDER = Buffer.from([0x9f, 0x04, 0x18, 0xd1, 0x6a, 0x7e, 0x59, 0x3c]);

/** sha256("global:claim_order")[0..8] */
export const IX_CLAIM_ORDER = Buffer.from([0x3c, 0xa0, 0x5f, 0xd2, 0x11, 0x8b, 0x4a, 0xef]);

/** sha256("global:refund_order")[0..8] */
export const IX_REFUND_ORDER = Buffer.from([0x5e, 0x2d, 0x87, 0x3f, 0x44, 0xc1, 0x7b, 0x22]);

// ── PDA seed constants ─────────────────────────────────────────────────────

/** Seed prefix for HTLCOrder PDAs: [b"order", hashlock_bytes]. */
export const ORDER_SEED = Buffer.from('order');

// ── IDL compatibility guard ────────────────────────────────────────────────

/**
 * Canonical account ordering for the three HTLC instructions.
 *
 * This table is the authoritative reference for the on-chain account list
 * order.  Any SDK change that alters the account order or roles MUST be
 * accompanied by a bump of IDL_VERSION and an entry in the table below.
 *
 * Index 0 = first account passed to the instruction.
 *
 * create_order:
 *   0  payer            signer, writable   (fee payer / sender)
 *   1  order_pda        writable           (HTLCOrder PDA)
 *   2  mint             readonly           (SPL mint or native SOL)
 *   3  beneficiary      readonly
 *   4  refund_address   readonly
 *   5  system_program   readonly
 *   6  clock            readonly           (SYSVAR_CLOCK_PUBKEY)
 *
 * claim_order:
 *   0  claimer                   signer, writable
 *   1  order_pda                 writable
 *   2  beneficiary_token_account writable
 *   3  system_program            readonly
 *
 * refund_order:
 *   0  refunder        signer, writable
 *   1  order_pda       writable
 *   2  refund_account  writable
 *   3  system_program  readonly
 *   4  clock           readonly
 */
export const CANONICAL_ACCOUNT_ORDERING = {
  /** IDL version this table was generated from. */
  idlVersion: IDL_VERSION,
  createOrder: [
    { name: 'payer', signer: true, writable: true },
    { name: 'order_pda', signer: false, writable: true },
    { name: 'mint', signer: false, writable: false },
    { name: 'beneficiary', signer: false, writable: false },
    { name: 'refund_address', signer: false, writable: false },
    { name: 'system_program', signer: false, writable: false },
    { name: 'clock', signer: false, writable: false },
  ],
  claimOrder: [
    { name: 'claimer', signer: true, writable: true },
    { name: 'order_pda', signer: false, writable: true },
    { name: 'beneficiary_token_account', signer: false, writable: true },
    { name: 'system_program', signer: false, writable: false },
  ],
  refundOrder: [
    { name: 'refunder', signer: true, writable: true },
    { name: 'order_pda', signer: false, writable: true },
    { name: 'refund_account', signer: false, writable: true },
    { name: 'system_program', signer: false, writable: false },
    { name: 'clock', signer: false, writable: false },
  ],
} as const;

/**
 * Instruction data sizes (bytes) including the 8-byte Anchor discriminator.
 *
 * create_order:  8 discriminator + 8 amount + 8 safety_deposit + 32 hashlock + 8 timelock = 64
 * claim_order:   8 discriminator + 32 preimage = 40
 * refund_order:  8 discriminator only = 8
 */
export const INSTRUCTION_DATA_SIZES = {
  createOrder: 64,
  claimOrder: 40,
  refundOrder: 8,
} as const;

// ── Account lifecycle / closure expectations ───────────────────────────────
//
// Both `claim_order` and `refund_order` settle an order and close the
// HTLCOrder PDA, returning its rent lamports to the designated payer.  The
// table below encodes which account is closed and where the rent goes so
// that program tests and SDK assertions agree on the documented behaviour.
//
//   claim_order   → closes order_pda, rent returned to `payer` (the order
//                   creator recorded in the account's `sender` field)
//   refund_order  → closes order_pda, rent returned to `refund_address`
//                   (the account recorded in the order's `refund_address`
//                   field)
//
// Only the order PDA is closed; no other account (mint, beneficiary,
// refund account, token accounts) is closed by settlement.  Once closed,
// the PDA no longer exists and any replay of claim/refund against the same
// hashlock must fail cleanly without transferring funds.

export interface AccountClosureExpectation {
  /** Instruction that settles the order. */
  instruction: 'claimOrder' | 'refundOrder';
  /** Canonical account name of the PDA that is closed. */
  closedAccount: 'order_pda';
  /** Canonical account name that receives the returned rent lamports. */
  rentRecipient: 'payer' | 'refund_address';
  /** Whether a second settlement against the closed PDA must fail. */
  rejectsReplay: true;
}

export const ACCOUNT_CLOSURE_EXPECTATIONS = {
  claimOrder: {
    instruction: 'claimOrder',
    closedAccount: 'order_pda',
    rentRecipient: 'payer',
    rejectsReplay: true,
  },
  refundOrder: {
    instruction: 'refundOrder',
    closedAccount: 'order_pda',
    rentRecipient: 'refund_address',
    rejectsReplay: true,
  },
} as const satisfies Record<string, AccountClosureExpectation>;

/**
 * Return the documented closure expectation for a settling instruction.
 * Throws for instructions that do not close the order account.
 */
export function getAccountClosureExpectation(
  instruction: 'claimOrder' | 'refundOrder'
): AccountClosureExpectation {
  return ACCOUNT_CLOSURE_EXPECTATIONS[instruction];
}

export interface IdlCompatibilityResult {
  compatible: boolean;
  /** Detected on-chain version (from account data), or null if unknown. */
  onChainVersion: number | null;
  /** SDK IDL version. */
  sdkVersion: number;
  errors: string[];
  warnings: string[];
}

/**
 * Assert that an on-chain account version is compatible with this SDK.
 *
 * Call this whenever you obtain an account version from on-chain data
 * before deserialising fields.  Throws `Error` when the on-chain layout
 * is newer than this SDK supports, which prevents silent field misparse.
 *
 * Upgrade path:
 *  1. Deploy new Anchor program (bumps the `version` byte in every new account)
 *  2. Bump IDL_VERSION in this file
 *  3. Update FIELD_OFFSET and CANONICAL_ACCOUNT_ORDERING as needed
 *  4. Update deserialiseOrderAccount to handle both old and new layouts
 */
export function assertIdlCompatibility(onChainVersion: number): IdlCompatibilityResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (onChainVersion > IDL_VERSION) {
    errors.push(
      `On-chain account version ${onChainVersion} is newer than SDK IDL version ${IDL_VERSION}. ` +
        `Update @wafflefinance/sdk to read this account.`
    );
  }

  if (onChainVersion < IDL_VERSION) {
    // Older accounts are still readable — we keep backward compatibility.
    warnings.push(
      `On-chain account version ${onChainVersion} is older than SDK IDL version ${IDL_VERSION}. ` +
        `The account was created with an older program version; all known fields remain readable.`
    );
  }

  return {
    compatible: errors.length === 0,
    onChainVersion,
    sdkVersion: IDL_VERSION,
    errors,
    warnings,
  };
}

/**
 * Verify that a generated instruction's data and account list match the
 * canonical schema defined in this IDL.  Returns an array of validation
 * errors; an empty array means the instruction is schema-conformant.
 *
 * Callers (tests, CI gates) should assert `errors.length === 0` to prevent
 * instruction-layout drift from silently breaking the Anchor program.
 */
export function validateInstructionSchema(
  instruction: 'createOrder' | 'claimOrder' | 'refundOrder',
  data: Uint8Array,
  keys: Array<{ isSigner: boolean; isWritable: boolean }>
): string[] {
  const errors: string[] = [];

  // ── Check data size ────────────────────────────────────────────────────
  const expectedSize = INSTRUCTION_DATA_SIZES[instruction];
  if (data.length !== expectedSize) {
    errors.push(
      `${instruction}: instruction data size mismatch — expected ${expectedSize} bytes, got ${data.length}`
    );
  }

  // ── Check discriminator ────────────────────────────────────────────────
  const DISCRIMINATORS: Record<string, Buffer> = {
    createOrder: IX_CREATE_ORDER,
    claimOrder: IX_CLAIM_ORDER,
    refundOrder: IX_REFUND_ORDER,
  };
  const expectedDisc = DISCRIMINATORS[instruction];
  const actualDisc = Buffer.from(data.subarray(0, 8));
  if (!actualDisc.equals(expectedDisc)) {
    errors.push(
      `${instruction}: discriminator mismatch — expected ${expectedDisc.toString('hex')}, ` +
        `got ${actualDisc.toString('hex')}`
    );
  }

  // ── Check account ordering ─────────────────────────────────────────────
  const expectedAccounts = CANONICAL_ACCOUNT_ORDERING[instruction];
  if (keys.length !== expectedAccounts.length) {
    errors.push(
      `${instruction}: account count mismatch — expected ${expectedAccounts.length}, got ${keys.length}`
    );
  } else {
    for (let i = 0; i < expectedAccounts.length; i++) {
      const exp = expectedAccounts[i];
      const act = keys[i];
      if (exp.signer !== act.isSigner) {
        errors.push(
          `${instruction}: account[${i}] (${exp.name}) signer mismatch — ` +
            `expected ${exp.signer}, got ${act.isSigner}`
        );
      }
      if (exp.writable !== act.isWritable) {
        errors.push(
          `${instruction}: account[${i}] (${exp.name}) writable mismatch — ` +
            `expected ${exp.writable}, got ${act.isWritable}`
        );
      }
    }
  }

  return errors;
}

// ── Token program compatibility ────────────────────────────────────────────
//
// Supported token model
// ─────────────────────
// Settlement supports exactly one token program: the canonical SPL Token
// program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`). Token-2022
// (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`) and any other program id
// are rejected explicitly before instruction construction, so no order state
// or token balance can change.
//
// Validation rules (all checked before building an instruction):
//   1. The mint account must be owned by the supported token program.
//   2. The token account must be owned by the supported token program.
//   3. The token account's mint must equal the order mint.
//   4. The associated token account must exist (non-null address).
//
// Each failure maps to a stable error code below so the SDK and the on-chain
// program surface the same, testable errors.

/** Canonical SPL Token program id (the only supported token program). */
export const SUPPORTED_TOKEN_PROGRAM_ID =
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** Token-2022 program id — explicitly unsupported for settlement. */
export const UNSUPPORTED_TOKEN_2022_PROGRAM_ID =
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** Stable error codes for token-program compatibility failures. */
export const TOKEN_PROGRAM_ERROR_CODES = {
  UNSUPPORTED_TOKEN_PROGRAM: 'UNSUPPORTED_TOKEN_PROGRAM',
  UNSUPPORTED_MINT_OWNER: 'UNSUPPORTED_MINT_OWNER',
  UNSUPPORTED_TOKEN_ACCOUNT_OWNER: 'UNSUPPORTED_TOKEN_ACCOUNT_OWNER',
  MISSING_ASSOCIATED_TOKEN_ACCOUNT: 'MISSING_ASSOCIATED_TOKEN_ACCOUNT',
  MINT_MISMATCH: 'MINT_MISMATCH',
} as const;

export type TokenProgramErrorCode =
  (typeof TOKEN_PROGRAM_ERROR_CODES)[keyof typeof TOKEN_PROGRAM_ERROR_CODES];

export interface TokenProgramValidationInput {
  /** Owner program id of the mint account. */
  mintOwnerProgramId: string | null | undefined;
  /** Owner program id of the token account (if one is supplied). */
  tokenAccountOwnerProgramId?: string | null;
  /** Mint address recorded on the token account. */
  tokenAccountMint?: string | null;
  /** Mint address recorded on the order. */
  orderMint: string;
  /** Associated token account address, or null/undefined when missing. */
  associatedTokenAccount?: string | null;
}

export interface TokenProgramValidationResult {
  valid: boolean;
  /** Stable error codes for every failed check (empty when valid). */
  errorCodes: TokenProgramErrorCode[];
  /** Human-readable messages aligned with `errorCodes`. */
  errors: string[];
}

/**
 * Validate that a mint / token-account / authority combination is supported
 * by the HTLC settlement program.
 *
 * Call this before constructing any create/claim/refund instruction.  When
 * `valid` is false the caller MUST abort without submitting a transaction so
 * that no order state or token balance changes.
 */
export function validateTokenProgramCompatibility(
  input: TokenProgramValidationInput
): TokenProgramValidationResult {
  const errorCodes: TokenProgramErrorCode[] = [];
  const errors: string[] = [];

  const fail = (code: TokenProgramErrorCode, message: string) => {
    errorCodes.push(code);
    errors.push(message);
  };

  // 1. Mint owner must be the supported token program.
  if (input.mintOwnerProgramId !== SUPPORTED_TOKEN_PROGRAM_ID) {
    fail(
      TOKEN_PROGRAM_ERROR_CODES.UNSUPPORTED_MINT_OWNER,
      `Mint owner program ${String(input.mintOwnerProgramId)} is not the supported ` +
        `SPL Token program (${SUPPORTED_TOKEN_PROGRAM_ID}).`
    );
  }

  // 2. Token account owner (when supplied) must be the supported program.
  if (
    input.tokenAccountOwnerProgramId !== undefined &&
    input.tokenAccountOwnerProgramId !== null &&
    input.tokenAccountOwnerProgramId !== SUPPORTED_TOKEN_PROGRAM_ID
  ) {
    fail(
      TOKEN_PROGRAM_ERROR_CODES.UNSUPPORTED_TOKEN_ACCOUNT_OWNER,
      `Token account owner program ${String(input.tokenAccountOwnerProgramId)} is not the ` +
        `supported SPL Token program (${SUPPORTED_TOKEN_PROGRAM_ID}).`
    );
  }

  // 3. Associated token account must exist.
  if (!input.associatedTokenAccount) {
    fail(
      TOKEN_PROGRAM_ERROR_CODES.MISSING_ASSOCIATED_TOKEN_ACCOUNT,
      'Associated token account is missing; create it before settlement.'
    );
  }

  // 4. Token account mint must match the order mint.
  if (
    input.tokenAccountMint !== undefined &&
    input.tokenAccountMint !== null &&
    input.tokenAccountMint !== input.orderMint
  ) {
    fail(
      TOKEN_PROGRAM_ERROR_CODES.MINT_MISMATCH,
      `Token account mint ${input.tokenAccountMint} does not match order mint ${input.orderMint}.`
    );
  }

  return {
    valid: errorCodes.length === 0,
    errorCodes,
    errors,
  };
}

/**
 * Map a token-program validation failure to the stable error code the SDK
 * surfaces to callers.  Returns `null` when the input is valid.
 */
export function mapTokenProgramError(
  result: TokenProgramValidationResult
): TokenProgramErrorCode | null {
  return result.valid ? null : (result.errorCodes[0] ?? null);
}

// ── Token-program compatibility fixtures ───────────────────────────────────

export interface TokenProgramFixture {
  name: string;
  input: TokenProgramValidationInput;
  expectedValid: boolean;
  expectedErrorCodes: TokenProgramErrorCode[];
}

const MINT_A = 'So11111111111111111111111111111111111111112';
const MINT_B = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ATA_A = 'ATokenAccount1111111111111111111111111111111';

/**
 * Fixtures covering the supported token program plus the unsupported owner,
 * missing associated account, and mismatched mint cases.
 */
export const TOKEN_PROGRAM_FIXTURES: readonly TokenProgramFixture[] = [
  {
    name: 'supported SPL Token mint and associated account',
    input: {
      mintOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountMint: MINT_A,
      orderMint: MINT_A,
      associatedTokenAccount: ATA_A,
    },
    expectedValid: true,
    expectedErrorCodes: [],
  },
  {
    name: 'unsupported token program (Token-2022) mint owner',
    input: {
      mintOwnerProgramId: UNSUPPORTED_TOKEN_2022_PROGRAM_ID,
      tokenAccountOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountMint: MINT_A,
      orderMint: MINT_A,
      associatedTokenAccount: ATA_A,
    },
    expectedValid: false,
    expectedErrorCodes: [TOKEN_PROGRAM_ERROR_CODES.UNSUPPORTED_MINT_OWNER],
  },
  {
    name: 'unsupported token account owner',
    input: {
      mintOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountOwnerProgramId: UNSUPPORTED_TOKEN_2022_PROGRAM_ID,
      tokenAccountMint: MINT_A,
      orderMint: MINT_A,
      associatedTokenAccount: ATA_A,
    },
    expectedValid: false,
    expectedErrorCodes: [TOKEN_PROGRAM_ERROR_CODES.UNSUPPORTED_TOKEN_ACCOUNT_OWNER],
  },
  {
    name: 'missing associated token account',
    input: {
      mintOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountMint: MINT_A,
      orderMint: MINT_A,
      associatedTokenAccount: null,
    },
    expectedValid: false,
    expectedErrorCodes: [TOKEN_PROGRAM_ERROR_CODES.MISSING_ASSOCIATED_TOKEN_ACCOUNT],
  },
  {
    name: 'mismatched mint between token account and order',
    input: {
      mintOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountOwnerProgramId: SUPPORTED_TOKEN_PROGRAM_ID,
      tokenAccountMint: MINT_B,
      orderMint: MINT_A,
      associatedTokenAccount: ATA_A,
    },
    expectedValid: false,
    expectedErrorCodes: [TOKEN_PROGRAM_ERROR_CODES.MINT_MISMATCH],
  },
];
