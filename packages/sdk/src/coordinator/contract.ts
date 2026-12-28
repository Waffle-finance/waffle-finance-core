/**
 * Coordinator HTTP API — typed wire contract.
 *
 * Every interface in this file mirrors an exact JSON shape that the
 * coordinator currently produces or consumes. They are intentionally
 * additive: new optional fields can be introduced on the backend without
 * breaking existing SDK consumers because TypeScript's structural typing
 * silently ignores unknown fields on assignment.
 *
 * Versioning strategy
 * ───────────────────
 * The coordinator does not yet embed a version token in every response, but
 * it does expose `version` in /health. To stay forward-compatible the SDK
 * marks all "new field" additions as optional (`field?: T`). If the backend
 * later adds a required field the SDK type is updated first, so the SDK
 * version gate moves to package semver rather than a runtime check.
 *
 * When a new field MUST exist to drive behaviour (e.g. a new status value)
 * a narrowGuard helper is provided so callers can opt in to the strict check
 * without breaking older consumers.
 */

import type { Chain, Direction, OrderStatus } from "../types/index.js";
import type { LiveRouteDirection } from "../routes/index.js";

// ── Supported directions on the coordinator (subset of SDK Direction) ────────

/**
 * The four swap directions the coordinator currently supports. The SDK
 * `Direction` type contains two additional values (`xlm_to_sol`,
 * `sol_to_xlm`) that are not yet live on the backend; CoordinatorDirection
 * represents only what the API actually accepts.
 *
 * Defined as an alias of the route registry's live-direction union so the wire
 * contract cannot drift from the registry: enabling a direction there widens
 * this type in the same commit.
 */
export type CoordinatorDirection = LiveRouteDirection;

// ── Wire shapes — responses ─────────────────────────────────────────────────

/** Source or destination leg as serialised by the coordinator. */
export interface CoordinatorChainLeg {
  chain: Chain;
  address: string;
  asset: string;
  /** Atomic units, decimal string. */
  amount: string;
  /** Present on source leg only. */
  safetyDeposit?: string;
  /** On-chain order id once the leg is locked. Null until then. */
  orderId: string | null;
  /** Transaction hash that created the on-chain lock. Null until locked. */
  lockTx: string | null;
  /** Block number of the lock transaction. Null until locked. */
  lockBlock: number | null;
  /** Absolute timelock as unix seconds. Null until locked. */
  timelock: number | null;
  /**
   * Canonical chain identifier produced by strict asset resolution for this
   * leg. Optional for forward compatibility with older coordinators.
   */
  resolvedChain?: string;
  /**
   * Canonical asset identifier produced by strict asset resolution for this
   * leg. Optional for forward compatibility with older coordinators.
   */
  resolvedAsset?: string;
}

/** Secret block returned on GET /api/orders/:id. */
export interface CoordinatorSecretBlock {
  /** True once the preimage has been revealed. */
  revealed: boolean;
  /**
   * The preimage value. Present only once revealed AND only if the
   * caller is a trusted operator. For public consumers this is null
   * even after reveal — use GET /api/secrets/:id instead.
   */
  preimage: string | null;
  /** Transaction hash of the reveal tx. Null until revealed. */
  revealedTx: string | null;
}

/**
 * A single order as returned by:
 *   GET  /api/orders/:id
 *   POST /api/orders/announce  (201 response)
 *   GET  /api/orders/history   (inside `transactions` array)
 */
export interface CoordinatorOrder {
  /** Canonical public order ID: `wf_0x<64-hex-chars>`. */
  id: string;
  direction: CoordinatorDirection;
  status: OrderStatus;
  /** SHA-256 hashlock as 0x-prefixed 64-char hex. */
  hashlock: string;
  src: CoordinatorChainLeg;
  dst: CoordinatorChainLeg;
  secret: CoordinatorSecretBlock;
  /** Resolver ETH address if a resolver filled the dst leg. Null otherwise. */
  resolver: string | null;
  /** Unix seconds when the order was first announced. */
  createdAt: number;
  /** Unix seconds of the most recent status update. */
  updatedAt: number;
}

/** Default page size for GET /api/orders/history (mirrors coordinator PAGINATION_POLICY.ordersHistory). */
export const COORDINATOR_HISTORY_DEFAULT_LIMIT = 50;

/** Maximum page size accepted by GET /api/orders/history (mirrors coordinator PAGINATION_POLICY.ordersHistory). */
export const COORDINATOR_HISTORY_MAX_LIMIT = 200;

/** Pagination metadata for offset-based history (legacy). */
export interface CoordinatorOffsetPagination {
  limit: number;
  offset: number;
  count: number;
}

/** Pagination metadata for cursor-based history (preferred). */
export interface CoordinatorCursorPagination {
  limit: number;
  count: number;
  /** Opaque base64url cursor. Null when there are no further pages. */
  nextCursor: string | null;
}

/** Response envelope for GET /api/orders/history. */
export interface CoordinatorHistoryResponse {
  transactions: CoordinatorOrder[];
  pagination: CoordinatorOffsetPagination | CoordinatorCursorPagination;
}

/** Response for GET /api/secrets/:publicId. */
export interface CoordinatorSecretResponse {
  publicId: string;
  preimage: string;
}

/** Response for POST /api/secrets/reveal (success). */
export interface CoordinatorRevealResponse {
  ok: true;
}

/**
 * Error envelope returned by the coordinator on 4xx/5xx responses.
 * The `error` field is a stable machine-readable code; `message` is
 * human-readable and may change between releases.
 */
export interface CoordinatorErrorResponse {
  error: string;
  message: string;
  /** Only present on SecretRevealError subtypes. */
  retryable?: boolean;
  /** Present when a timed-out mutation may have committed. */
  outcome?: "unknown";
}

/** Response for GET /health. */
export interface CoordinatorHealthResponse {
  /** Schema contract version (e.g. `1`). Optional for backward compatibility with older coordinators. */
  schemaVersion?: number;
  status: "ok" | "degraded";
  mode?: "healthy" | "partially_healthy" | "degraded";
  degradedServices?: string[];
  service: string;
  version: string;
  uptimeSeconds: number;
  timestamp: string;
  reconciliation?: {
    lastRunAt: number | null;
    lastRunOk: boolean | null;
    eventsReplayed: number;
  } | null;
  soroban?: {
    state: "connected" | "degraded" | "stale" | "inactive";
    lastPollAgeSeconds: number;
    lastEventAgeSeconds: number;
    lastProcessedLedger: number;
  } | null;
}

/** Response for GET /readyz. */
export interface CoordinatorReadinessResponse {
  /** Schema contract version (e.g. `1`). Optional for backward compatibility with older coordinators. */
  schemaVersion?: number;
  status: "ok" | "degraded";
  mode?: "healthy" | "partially_healthy" | "degraded";
  degradedServices?: string[];
  service: string;
  version: string;
  uptimeSeconds: number;
  timestamp: string;
  checks: Array<{
    name: string;
    ok: boolean;
    detail?: string;
    latencyMs?: number;
  }>;
}

// ── Wire shapes — requests ──────────────────────────────────────────────────

/**
 * Body for POST /api/orders/announce.
 * Field names and types mirror the coordinator's `announceSchema` exactly.
 */
export interface CoordinatorAnnounceRequest {
  direction: CoordinatorDirection;
  hashlock: string;
  srcChain: Chain;
  srcAddress: string;
  srcAsset: string;
  /** Atomic units, decimal string. */
  srcAmount: string;
  /** Atomic units, decimal string. */
  srcSafetyDeposit: string;
  dstChain: Chain;
  dstAddress: string;
  dstAsset: string;
  /** Atomic units, decimal string. */
  dstAmount: string;
  /**
   * Canonical chain identifier produced by strict asset resolution for the
   * source leg. Optional for forward compatibility with older coordinators.
   */
  srcResolvedChain?: string;
  /**
   * Canonical asset identifier produced by strict asset resolution for the
   * source leg. Optional for forward compatibility with older coordinators.
   */
  srcResolvedAsset?: string;
  /**
   * Canonical chain identifier produced by strict asset resolution for the
   * destination leg. Optional for forward compatibility with older coordinators.
   */
  dstResolvedChain?: string;
  /**
   * Canonical asset identifier produced by strict asset resolution for the
   * destination leg. Optional for forward compatibility with older coordinators.
   */
  dstResolvedAsset?: string;
}

/** Body for POST /api/secrets/reveal. */
export interface CoordinatorRevealRequest {
  publicId: string;
  /** 0x-prefixed hex preimage. */
  preimage: string;
  /** Transaction hash of the reveal. */
  txHash: string;
}

// ── Type guards ─────────────────────────────────────────────────────────────

/** Narrow a pagination block to the cursor variant. */
export function isCursorPagination(
  p: CoordinatorOffsetPagination | CoordinatorCursorPagination
): p is CoordinatorCursorPagination {
  return "nextCursor" in p;
}

/** Machine-readable deprecation and sunset metadata extracted from coordinator response headers. */
export interface CoordinatorApiDeprecationInfo {
  method: string;
  path: string;
  status: number;
  apiVersion?: string;
  /** Raw `Deprecation` header value (e.g. `"@1767225600"` or `"true"`). */
  deprecation?: string;
  /** Parsed deprecation timestamp when `Deprecation` is an `@<unix-seconds>` or HTTP-date value. */
  deprecatedAt?: Date | null;
  /** Raw `Sunset` header value (RFC 8594 HTTP-date). */
  sunset?: string;
  /** Parsed sunset timestamp when `Sunset` is a valid date. */
  sunsetAt?: Date | null;
  /** Parsed RFC 8288 `Link` relations relevant to deprecation. */
  links?: {
    deprecation?: string;
    successorVersion?: string;
  };
  /** Human-readable warning from `X-Api-Warning`. */
  warning?: string;
  /** Legacy coordinator `X-Api-Deprecated` header value. */
  legacyDeprecated?: string;
}

function parseHttpOrUnixDate(raw: string | null): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("@")) {
    const seconds = Number(trimmed.slice(1));
    if (Number.isFinite(seconds)) {
      const date = new Date(seconds * 1000);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function parseDeprecationLinks(raw: string | null): { deprecation?: string; successorVersion?: string } | undefined {
  if (!raw) return undefined;
  const links: { deprecation?: string; successorVersion?: string } = {};
  for (const part of raw.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?([^";,\s]+)"?/i.exec(part.trim());
    if (!match) continue;
    const url = match[1];
    const rel = match[2]?.toLowerCase();
    if (rel === "deprecation") links.deprecation = url;
    else if (rel === "successor-version") links.successorVersion = url;
  }
  return links.deprecation || links.successorVersion ? links : undefined;
}

/**
 * Parse deprecation/sunset metadata from HTTP response headers.
 * Returns `null` when no deprecation metadata is present (active endpoints).
 */
export function parseDeprecationHeaders(
  headers: Headers | undefined,
  context: { method: string; path: string; status: number },
): CoordinatorApiDeprecationInfo | null {
  if (!headers) return null;

  const deprecation = headers.get("Deprecation") ?? undefined;
  const sunset = headers.get("Sunset") ?? undefined;
  const legacyDeprecated = headers.get("X-Api-Deprecated") ?? undefined;
  const warning = headers.get("X-Api-Warning") ?? undefined;
  const apiVersion = headers.get("X-API-Version") ?? undefined;
  const links = parseDeprecationLinks(headers.get("Link"));

  if (!deprecation && !sunset && !legacyDeprecated && !warning && !links) {
    return null;
  }

  return {
    method: context.method,
    path: context.path,
    status: context.status,
    ...(apiVersion ? { apiVersion } : {}),
    ...(deprecation ? { deprecation, deprecatedAt: parseHttpOrUnixDate(deprecation) } : {}),
    ...(sunset ? { sunset, sunsetAt: parseHttpOrUnixDate(sunset) } : {}),
    ...(links ? { links } : {}),
    ...(warning ? { warning } : {}),
    ...(legacyDeprecated ? { legacyDeprecated } : {}),
  };
}

/** True when the response is an error envelope. */
export function isCoordinatorError(body: unknown): body is CoordinatorErrorResponse {
  return (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof (body as CoordinatorErrorResponse).error === "string"
  );
}
