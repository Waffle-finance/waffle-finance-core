/**
 * Consumer-compat fixture: Soroban entry points.
 *
 * Verifies that `@wafflefinance/sdk/soroban`, `@wafflefinance/sdk/soroban/adapter`,
 * and `@wafflefinance/sdk/soroban/orchestrator` resolve and export their
 * documented symbols.  These entry points load stellar-sdk.
 *
 * Runtime support: Node ESM and Soroban-aware browser builds with explicit
 * Node polyfills.  NOT supported in a standard browser bundle — stellar-sdk
 * uses Node built-ins (crypto, http) without polyfills.  See README note ².
 *
 * This file is type-checked by `npm run typecheck:consumers`.
 */

// ── @wafflefinance/sdk/soroban ────────────────────────────────────────────────
import {
  SorobanHTLCClient,
  makeKeypairSigner,
} from "@wafflefinance/sdk/soroban";
import type {
  SorobanHTLCClientOptions,
  SorobanCreateOrderInput,
  SorobanSigner,
} from "@wafflefinance/sdk/soroban";

// Structural type check for options.
const _opts: SorobanHTLCClientOptions = {
  contractId: "CDIKSJKVMXKGBRD3BBEBMF7Q4GQJ52ECU6R6G5HEKXKXVGGWK2CTA6JK",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
};

// ── @wafflefinance/sdk/soroban/adapter ────────────────────────────────────────
import {
  SorobanHTLCAdapter,
  encodeSorobanOrderRef,
  decodeSorobanOrderRef,
} from "@wafflefinance/sdk/soroban/adapter";
import type { SorobanAdapterCreateInput } from "@wafflefinance/sdk/soroban/adapter";
import type { IHTLCClient } from "@wafflefinance/sdk/htlc-client";

type _AdapterIsClient = SorobanHTLCAdapter extends IHTLCClient ? true : false;
const _adapterIsClient: _AdapterIsClient = true;

// encode/decode must be inverse functions over arbitrary hex strings.
const _encoded: string = encodeSorobanOrderRef("0x" + "ab".repeat(32));
const _decoded: string = decodeSorobanOrderRef(_encoded);

// ── @wafflefinance/sdk/soroban/orchestrator ───────────────────────────────────
import { orchestrateTransaction } from "@wafflefinance/sdk/soroban/orchestrator";

// orchestrateTransaction must be callable (function type check).
const _isFunction: boolean = typeof orchestrateTransaction === "function";

export { _opts, _adapterIsClient, _encoded, _decoded, _isFunction };
