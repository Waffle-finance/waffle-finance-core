/**
 * Consumer-compat fixture: chain-neutral entry points.
 *
 * Verifies that the chain-neutral subpaths resolve correctly and export the
 * documented symbols.  These imports must work in both browser (bundler) and
 * Node ESM environments — no chain SDK is loaded by any of them (except
 * ./secrets which pulls viem for keccak256; see README note ¹).
 *
 * This file is type-checked by `npm run typecheck:consumers` and exercised
 * by `npm test` via the standard vitest run.  A missing or renamed export
 * causes a compile error here before it can silently break a consumer.
 */

// ── @wafflefinance/sdk/types ──────────────────────────────────────────────────
import {
  ORDER_STATUSES,
  TERMINAL_ORDER_STATUSES,
  isOrderStatus,
} from "@wafflefinance/sdk/types";
import type {
  Chain,
  Direction,
  OrderStatus,
  TerminalOrderStatus,
  Order,
  ChainLeg,
  ResolverInfo,
} from "@wafflefinance/sdk/types";

const _chain: Chain = "ethereum";
const _direction: Direction = "eth_to_xlm";
const _status: OrderStatus = ORDER_STATUSES[0];
const _terminal: TerminalOrderStatus = TERMINAL_ORDER_STATUSES[0];
const _isStatus: boolean = isOrderStatus("completed");

// ── @wafflefinance/sdk/htlc-client ────────────────────────────────────────────
import { HTLCError } from "@wafflefinance/sdk/htlc-client";
import type {
  IHTLCClient,
  HTLCCreateResult,
  HTLCTxResult,
  HTLCErrorCode,
} from "@wafflefinance/sdk/htlc-client";

const _htlcErr = new HTLCError({ code: "tx_rejected", message: "reverted" });
const _code: HTLCErrorCode = _htlcErr.code;
const _retryable: boolean = _htlcErr.retryable;

// ── @wafflefinance/sdk/state-machine ──────────────────────────────────────────
import {
  ORDER_STATUS_TRANSITIONS,
  InvalidTransitionError,
  canTransition,
  requireTransition,
  isTerminal,
  nextStatesOf,
} from "@wafflefinance/sdk/state-machine";

const _canTransition: boolean = canTransition("src_locked", "dst_locked");
const _isTerminal: boolean = isTerminal("completed");
const _next: OrderStatus[] = nextStatesOf("announced");

// ── @wafflefinance/sdk/assets ─────────────────────────────────────────────────
import {
  NATIVE_ETH_ADDRESS,
  NATIVE_STELLAR_ASSET,
  NATIVE_SOL_MINT,
  resolveStellarAsset,
  resolveEthereumToken,
  isSupportedEthToStellar,
  UnsupportedAssetError,
} from "@wafflefinance/sdk/assets";

const _ethAddr: string = NATIVE_ETH_ADDRESS;
const _xlmAsset: string = NATIVE_STELLAR_ASSET;
const _solMint: string = NATIVE_SOL_MINT;
const _isSupportedEthXlm: boolean = isSupportedEthToStellar(NATIVE_ETH_ADDRESS, "testnet");

// ── @wafflefinance/sdk/routes ─────────────────────────────────────────────────
import {
  ROUTE_IDS,
  isSupportedRoute,
  listRoutesForNetwork,
  formatRouteId,
  parseRouteId,
  SUPPORTED_CHAINS,
} from "@wafflefinance/sdk/routes";

const _isRoute: boolean = isSupportedRoute({
  direction: "eth_to_xlm",
  tokenGroup: "usdc",
  network: "testnet",
});
const _routes = listRoutesForNetwork("testnet");

// ── @wafflefinance/sdk/routes/fee-policy ──────────────────────────────────────
import {
  estimateRouteFee,
  getRouteFeePolicy,
  ROUTE_FEE_POLICIES,
} from "@wafflefinance/sdk/routes/fee-policy";

// ── @wafflefinance/sdk/coordinator ────────────────────────────────────────────
import {
  CoordinatorClient,
  CoordinatorError,
  CoordinatorApiError,
  CoordinatorNetworkError,
  CoordinatorParseError,
  CoordinatorValidationError,
  SUPPORTED_DIRECTIONS,
  validateAnnounceRequest,
} from "@wafflefinance/sdk/coordinator";
import type {
  CoordinatorOrder,
  CoordinatorAnnounceRequest,
  CoordinatorClientOptions,
} from "@wafflefinance/sdk/coordinator";

const _client = new CoordinatorClient({ baseUrl: "https://coordinator.example" });
const _apiErr = new CoordinatorApiError(409, "conflict", "already exists");
const _netErr = new CoordinatorNetworkError("timeout");
const _valErr = new CoordinatorValidationError("bad field", "hashlock");
const _isCErr: boolean = _apiErr instanceof CoordinatorError;

// ── @wafflefinance/sdk/config-validation ──────────────────────────────────────
import {
  SdkConfigurationError,
  validateRpcUrl,
  validateEthereumAddress,
  validateChainId,
} from "@wafflefinance/sdk/config-validation";

// ── @wafflefinance/sdk/approval ───────────────────────────────────────────────
import {
  APPROVAL_SEMANTICS,
  normalizeApprovalMessage,
  isApprovalError,
} from "@wafflefinance/sdk/approval";

// Suppress "unused variable" warnings — the fixture's purpose is the
// import resolution and type assignment, not runtime assertions.
export {
  _chain, _direction, _status, _terminal, _isStatus,
  _htlcErr, _code, _retryable,
  _canTransition, _isTerminal, _next,
  _ethAddr, _xlmAsset, _solMint, _isSupportedEthXlm,
  _isRoute, _routes,
  _client, _apiErr, _netErr, _valErr, _isCErr,
};
