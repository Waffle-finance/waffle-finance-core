/**
 * Chain-aware asset normalization layer (issue #316).
 *
 * `NormalizedAsset` is the stable descriptor that the bridge flow and quote
 * pipeline receive for every token the user can select. It is produced by
 * `normalizeAsset`, which resolves native vs contract identity, normalises the
 * symbol casing, and attaches a `canonicalId` that uniquely identifies the
 * asset across all supported chains.
 *
 * Design goals:
 *  - Deterministic: same input always produces the same `canonicalId`.
 *  - No symbol collisions: USDC on Ethereum and USDC on Stellar get distinct ids.
 *  - Native-asset aware: ETH with no address and ETH with the zero address both
 *    resolve to the canonical native ETH descriptor.
 *  - Extensible: adding Soroban or Solana contract tokens is additive.
 */

export type SupportedChain = 'ethereum' | 'stellar' | 'solana';

export interface NormalizedAsset {
  chain: SupportedChain;
  symbol: string;
  name: string;
  decimals: number;
  /** Contract address for non-native assets; undefined for native assets. */
  address?: string;
  isNative: boolean;
  logo?: string;
  /** Stable unique id: `chain:native:SYMBOL` or `chain:contract:SYMBOL:address`. */
  canonicalId: string;
}

// Well-known native assets. These are returned verbatim (modulo optional logo)
// when a token with a matching chain + symbol has no address.
const NATIVE_ASSETS: Record<SupportedChain, NormalizedAsset> = {
  ethereum: {
    chain: 'ethereum',
    symbol: 'ETH',
    name: 'Ethereum',
    decimals: 18,
    isNative: true,
    logo: '/images/eth.png',
    canonicalId: 'ethereum:native:ETH',
  },
  stellar: {
    chain: 'stellar',
    symbol: 'XLM',
    name: 'Stellar Lumens',
    decimals: 7,
    isNative: true,
    logo: '/images/xlm.png',
    canonicalId: 'stellar:native:XLM',
  },
  solana: {
    chain: 'solana',
    symbol: 'SOL',
    name: 'Solana',
    decimals: 9,
    isNative: true,
    logo: '/images/sol.svg',
    canonicalId: 'solana:native:SOL',
  },
};

function isZeroAddress(address: string): boolean {
  return /^0x0+$/i.test(address) || address === '0x0000000000000000000000000000000000000000';
}

function buildCanonicalId(
  chain: SupportedChain,
  symbol: string,
  address: string | undefined,
): string {
  if (!address) return `${chain}:native:${symbol}`;
  return `${chain}:contract:${symbol}:${address.toLowerCase()}`;
}

/** Raw token record accepted by the asset resolution helpers. */
export interface RawAssetInput {
  chain: SupportedChain;
  symbol: string;
  name: string;
  decimals: number;
  address?: string;
  logo?: string;
}

/** Typed error returned by strict resolution when an asset is unsupported. */
export interface UnsupportedAssetError {
  code: 'UNSUPPORTED_ASSET';
  chain: SupportedChain;
  symbol: string;
  address?: string;
  reason: string;
}

/** Result of strict asset resolution: a validated asset or a typed error. */
export type StrictAssetResult =
  | { ok: true; asset: NormalizedAsset }
  | { ok: false; error: UnsupportedAssetError };

/**
 * Produce a normalised, stable asset descriptor from a raw token record.
 *
 * LENIENT / COMPATIBILITY HELPER — read-only paths only.
 *
 * This helper intentionally retains legacy fallback behaviour (see rule 3
 * below) and MUST NOT be used as the only settlement validation when
 * constructing orders or quotes. Use `resolveAssetStrict` for transaction
 * flows so unsupported tokens can never silently fall back to a native asset.
 *
 * Rules applied in order:
 *  1. Symbol is upper-cased.
 *  2. If the address is absent or zero and the symbol matches the chain's
 *     native asset, the canonical native descriptor is returned.
 *  3. If the address is absent or zero but the symbol does NOT match the known
 *     native asset, the token is still treated as native (isNative: true) with
 *     no address.
 *  4. Otherwise the token is a contract asset; the address is lower-cased to
 *     ensure consistent canonicalId construction.
 */
export function normalizeAsset(raw: RawAssetInput): NormalizedAsset {
  const symbol = raw.symbol.toUpperCase();
  const hasNoAddress = !raw.address || raw.address.trim() === '' || isZeroAddress(raw.address);

  if (hasNoAddress) {
    const nativeCandidate = NATIVE_ASSETS[raw.chain];
    if (nativeCandidate && nativeCandidate.symbol === symbol) {
      return { ...nativeCandidate, logo: raw.logo ?? nativeCandidate.logo };
    }
    // Non-standard native asset (e.g. wrapped native with no address)
    return {
      chain: raw.chain,
      symbol,
      name: raw.name,
      decimals: raw.decimals,
      address: undefined,
      isNative: true,
      logo: raw.logo,
      canonicalId: buildCanonicalId(raw.chain, symbol, undefined),
    };
  }

  const normalizedAddress = raw.address!.toLowerCase();
  return {
    chain: raw.chain,
    symbol,
    name: raw.name,
    decimals: raw.decimals,
    address: normalizedAddress,
    isNative: false,
    logo: raw.logo,
    canonicalId: buildCanonicalId(raw.chain, symbol, normalizedAddress),
  };
}

/**
 * Strictly resolve a raw token record into a fully validated asset.
 *
 * Unlike `normalizeAsset`, this never falls back to a native asset. A token
 * with no (or zero) address is only accepted when its symbol matches the
 * chain's known native asset; any other address-less token, unknown chain, or
 * malformed contract address yields a typed `UNSUPPORTED_ASSET` error.
 *
 * Use this for transaction flows (order construction, quote validation, bridge
 * form submission).
 */
export function resolveAssetStrict(raw: RawAssetInput): StrictAssetResult {
  const chain = raw.chain;
  const nativeCandidate = NATIVE_ASSETS[chain];
  if (!nativeCandidate) {
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED_ASSET',
        chain,
        symbol: raw.symbol,
        address: raw.address,
        reason: `Unsupported chain: ${String(chain)}`,
      },
    };
  }

  const symbol = raw.symbol.trim().toUpperCase();
  if (!symbol) {
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED_ASSET',
        chain,
        symbol: raw.symbol,
        address: raw.address,
        reason: 'Missing asset symbol',
      },
    };
  }

  const hasNoAddress = !raw.address || raw.address.trim() === '' || isZeroAddress(raw.address);

  if (hasNoAddress) {
    if (nativeCandidate.symbol === symbol) {
      return {
        ok: true,
        asset: { ...nativeCandidate, logo: raw.logo ?? nativeCandidate.logo },
      };
    }
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED_ASSET',
        chain,
        symbol,
        address: raw.address,
        reason: `Asset ${symbol} on ${chain} has no contract address and is not the native asset`,
      },
    };
  }

  const normalizedAddress = raw.address!.trim().toLowerCase();
  if (!/^[a-z0-9:]+$/.test(normalizedAddress)) {
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED_ASSET',
        chain,
        symbol,
        address: raw.address,
        reason: `Malformed contract address: ${raw.address}`,
      },
    };
  }

  return {
    ok: true,
    asset: {
      chain,
      symbol,
      name: raw.name,
      decimals: raw.decimals,
      address: normalizedAddress,
      isNative: false,
      logo: raw.logo,
      canonicalId: buildCanonicalId(chain, symbol, normalizedAddress),
    },
  };
}

/** Returns true iff two assets represent the same token on the same chain. */
export function assetsAreEqual(a: NormalizedAsset, b: NormalizedAsset): boolean {
  return a.canonicalId === b.canonicalId;
}

/** Returns the canonical native asset descriptor for the given chain. */
export function getNativeAsset(chain: SupportedChain): NormalizedAsset {
  return NATIVE_ASSETS[chain];
}
