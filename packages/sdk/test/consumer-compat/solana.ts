/**
 * Consumer-compat fixture: Solana entry points.
 *
 * Verifies that the Solana subpaths resolve and export their documented
 * symbols.  These entry points load @solana/web3.js.
 *
 * Runtime support:
 * - Node ESM: Tested (all Solana entry points).
 * - Browser (bundler): Experimental — web3.js v1 bundles `ws` and `node-fetch`
 *   which require polyfills in Webpack/Vite.  See README note ³.
 * - `./solana/wallet` is browser-only: exports Phantom provider helpers that
 *   rely on `window.phantom`.  See README note ⁴.
 *
 * This file is type-checked by `npm run typecheck:consumers`.
 */

// ── @wafflefinance/sdk/solana ─────────────────────────────────────────────────
import {
  SolanaHTLCClient,
} from "@wafflefinance/sdk/solana";
import type {
  SolanaHTLCClientOptions,
  SolanaCreateOrderInput,
  SolanaOrderData,
  SolanaSigner,
} from "@wafflefinance/sdk/solana";

const _opts: SolanaHTLCClientOptions = {
  programId: "PLACEHOLDER",
  rpcUrl: "https://api.devnet.solana.com",
};

// ── @wafflefinance/sdk/solana/adapter ─────────────────────────────────────────
import { SolanaHTLCAdapter } from "@wafflefinance/sdk/solana/adapter";
import type { IHTLCClient } from "@wafflefinance/sdk/htlc-client";

type _AdapterIsClient = SolanaHTLCAdapter extends IHTLCClient ? true : false;
const _adapterIsClient: _AdapterIsClient = true;

// ── @wafflefinance/sdk/solana/rpc-provider ────────────────────────────────────
import {
  SolanaRpcProvider,
  SolanaRpcFallbackExhaustedError,
  createSolanaRpcProvider,
} from "@wafflefinance/sdk/solana/rpc-provider";
import type {
  SolanaRpcProviderOptions,
  SolanaProviderHealth,
} from "@wafflefinance/sdk/solana/rpc-provider";

// createSolanaRpcProvider must accept an array of endpoint strings.
const _providerOpts: SolanaRpcProviderOptions = {
  endpoints: ["https://api.devnet.solana.com"],
};

// ── @wafflefinance/sdk/solana/account-validation ──────────────────────────────
import {
  AccountValidationError,
  validateSolanaAddress,
  validateOrderPda,
} from "@wafflefinance/sdk/solana/account-validation";
import type {
  AccountValidationCode,
  AccountValidationResult,
} from "@wafflefinance/sdk/solana/account-validation";

// ── @wafflefinance/sdk/solana/idl ─────────────────────────────────────────────
// idl is chain-neutral at runtime (no web3.js dependency).
import {
  assertIdlCompatibility,
  validateInstructionSchema,
  CANONICAL_ACCOUNT_ORDERING,
  INSTRUCTION_DATA_SIZES,
} from "@wafflefinance/sdk/solana/idl";
import type { IdlCompatibilityResult } from "@wafflefinance/sdk/solana/idl";

const _hasOrdering: boolean = Array.isArray(CANONICAL_ACCOUNT_ORDERING);

export {
  _opts,
  _adapterIsClient,
  _providerOpts,
  _hasOrdering,
};
