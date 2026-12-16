/**
 * Consumer-compat fixture: Ethereum entry points.
 *
 * Verifies that `@wafflefinance/sdk/ethereum` and
 * `@wafflefinance/sdk/ethereum/adapter` resolve and export their documented
 * symbols.  Both entry points load viem; they are supported in browser
 * (bundler) and Node ESM environments.
 *
 * This file is type-checked by `npm run typecheck:consumers`.
 */

// ── @wafflefinance/sdk/ethereum ───────────────────────────────────────────────
import {
  EthereumHTLCClient,
  HTLC_ESCROW_ABI,
} from "@wafflefinance/sdk/ethereum";
import type {
  CreateOrderInput,
  EthereumHTLCClientOptions,
  OrderData,
} from "@wafflefinance/sdk/ethereum";

// Structural type check: EthereumHTLCClientOptions must accept required fields.
const _opts: EthereumHTLCClientOptions = {
  escrowAddress: "0xb352339BEb146f2699d28D736700B953988bB178",
  publicClient: null as unknown as EthereumHTLCClientOptions["publicClient"],
};

// HTLC_ESCROW_ABI must be a non-empty readonly array.
const _abiLength: number = HTLC_ESCROW_ABI.length;

// ── @wafflefinance/sdk/ethereum/adapter ───────────────────────────────────────
import { EthereumHTLCAdapter } from "@wafflefinance/sdk/ethereum/adapter";
import type { IHTLCClient } from "@wafflefinance/sdk/htlc-client";

// EthereumHTLCAdapter must be assignable to IHTLCClient (structural check).
type _AdapterIsClient = EthereumHTLCAdapter extends IHTLCClient ? true : false;
const _adapterIsClient: _AdapterIsClient = true;

export { _opts, _abiLength, _adapterIsClient };
