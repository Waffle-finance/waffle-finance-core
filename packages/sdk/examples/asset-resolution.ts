/**
 * Example: resolving the equivalent asset across a bridge path.
 *
 * The SDK's `Direction` type (@wafflefinance/sdk/types) enumerates six
 * possible pairings across the three supported chains, but the coordinator
 * currently only accepts four of them — `SUPPORTED_DIRECTIONS` from
 * @wafflefinance/sdk/coordinator is the single source of truth for what's
 * actually live:
 *
 *   | Direction    | Live on coordinator? | Resolver                          |
 *   |--------------|-----------------------|-----------------------------------|
 *   | eth_to_xlm   | yes                   | resolveStellarAsset               |
 *   | xlm_to_eth   | yes                   | resolveEthereumToken               |
 *   | eth_to_sol   | yes                   | resolveSolanaAsset                 |
 *   | sol_to_eth   | yes                   | resolveEthereumTokenFromSolana      |
 *   | xlm_to_sol   | not yet               | (no direct resolver — route via ETH)|
 *   | sol_to_xlm   | not yet               | (no direct resolver — route via ETH)|
 *
 * All asset resolvers pivot through Ethereum today, which is why there is no
 * `resolveStellarAssetFromSolana`-style helper: a Stellar<->Solana swap isn't
 * representable as a single coordinator-supported direction yet.
 *
 * IMPORTANT — strict vs. lenient resolution:
 *
 * The lenient `resolve*` helpers (`resolveStellarAsset`, `resolveEthereumToken`,
 * `resolveSolanaAsset`, `resolveEthereumTokenFromSolana`) intentionally retain
 * fallback behavior for legacy read paths and documented compatibility. They
 * must NOT be used as the only settlement validation when constructing orders:
 * an unsupported token could silently fall back to a native asset.
 *
 * Transaction flows (order construction, quote validation, bridge forms) must
 * use the strict resolution path (`resolveAssetStrict`), which returns either a
 * fully validated asset or a typed `UnsupportedAssetError` result.
 */

import { SUPPORTED_DIRECTIONS, type CoordinatorDirection } from "../src/coordinator/index.js";
import type { Direction } from "../src/types/index.js";
import {
  resolveAssetStrict,
  type AssetMappingNetwork,
  type UnsupportedAssetError,
} from "../src/assets/index.js";

export function isDirectionLive(direction: Direction): direction is CoordinatorDirection {
  return (SUPPORTED_DIRECTIONS as readonly string[]).includes(direction);
}

/**
 * Strictly resolve the destination asset identifier for a given source asset
 * and direction, for the four directions the coordinator currently accepts.
 *
 * This is the path order construction must use: an unsupported token returns a
 * typed `UnsupportedAssetError` instead of falling back to a native asset.
 *
 * @returns either `{ ok: true, asset }` with the validated destination asset
 *          identifier, or `{ ok: false, error }` with a typed
 *          `UnsupportedAssetError`.
 */
export function resolveDestinationAsset(
  direction: CoordinatorDirection,
  srcAsset: string,
  network: AssetMappingNetwork = "testnet"
):
  | { ok: true; asset: string }
  | { ok: false; error: UnsupportedAssetError } {
  switch (direction) {
    case "eth_to_xlm": {
      const result = resolveAssetStrict("stellar", srcAsset, network);
      if (!result.ok) return result;
      const asset = result.asset;
      return {
        ok: true,
        asset: asset.issuer ? `${asset.code}:${asset.issuer}` : asset.code,
      };
    }
    case "xlm_to_eth": {
      const result = resolveAssetStrict("ethereum", srcAsset, network);
      if (!result.ok) return result;
      return { ok: true, asset: result.asset };
    }
    case "eth_to_sol": {
      const result = resolveAssetStrict("solana", srcAsset, network);
      if (!result.ok) return result;
      return { ok: true, asset: result.asset.mint };
    }
    case "sol_to_eth": {
      const result = resolveAssetStrict("ethereum-from-solana", srcAsset, network);
      if (!result.ok) return result;
      return { ok: true, asset: result.asset };
    }
  }
}

/**
 * Example order-construction flow that validates assets strictly before
 * creating a transaction. Unsupported tokens surface as a typed error rather
 * than silently resolving to a native asset.
 */
export function buildOrderDestination(
  direction: CoordinatorDirection,
  srcAsset: string,
  network: AssetMappingNetwork = "testnet"
): { ok: true; asset: string } | { ok: false; error: UnsupportedAssetError } {
  const resolved = resolveDestinationAsset(direction, srcAsset, network);
  if (!resolved.ok) {
    // Typed unsupported-asset error arm: abort order construction.
    return { ok: false, error: resolved.error };
  }
  return resolved;
}
