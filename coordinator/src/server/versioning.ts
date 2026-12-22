/**
 * API versioning infrastructure for the coordinator.
 *
 * Establishes a stable versioning strategy for public routes so the frontend
 * and external consumers can adapt gracefully when the API evolves.
 *
 * Design principles:
 *  - Version is specified via Accept header (e.g., Accept: application/vnd.waffle.v1+json)
 *  - Routes default to the latest version when no header is provided
 *  - New fields are added additively (backward compatible)
 *  - Deprecated fields remain for at least 2 major versions
 *  - Breaking changes require a new major version
 *
 * Version history:
 *  - v1: Initial coordinator API (current)
 *    - Order queries (GET /orders/:id, GET /orders/history)
 *    - Secrets (GET /secrets/:hashlock)
 *    - Readiness (GET /readyz)
 *  - v2: (future) Adds order export and versioned order response shape
 */

import type { Request, Response, NextFunction } from "express";

/** Supported API versions. */
export type ApiVersion = "v1" | "v2";

/** Default version when no Accept header is provided. */
export const DEFAULT_API_VERSION: ApiVersion = "v1";

/** Latest stable version (for new integrations). */
export const LATEST_API_VERSION: ApiVersion = "v1";

/** Lifecycle state of an API version or endpoint. */
export type ApiLifecycleStatus = "active" | "deprecated" | "sunset";

/**
 * Machine-readable lifecycle metadata for an API version or route.
 *
 * Active entries emit no deprecation headers. Deprecated and sunset entries
 * emit standard HTTP headers (`Deprecation`, `Sunset`, `Link`) alongside the
 * legacy coordinator headers (`X-Api-Deprecated`, `X-Api-Warning`).
 */
export interface ApiLifecycleMetadata {
  status: ApiLifecycleStatus;
  /** ISO-8601 date/timestamp when deprecation took effect. */
  deprecatedAt?: string;
  /** ISO-8601 date/timestamp when the version or route is scheduled for removal. */
  sunsetAt?: string;
  /** Replacement endpoint URL or path (emitted as Link rel="successor-version"). */
  successor?: string;
  /** Replacement API version identifier when deprecating a whole version. */
  successorVersion?: ApiVersion;
  /** URL to migration/deprecation documentation (emitted as Link rel="deprecation"). */
  deprecationUrl?: string;
  /** Optional human-readable warning emitted in X-Api-Warning and 410 responses. */
  message?: string;
}

/** Per-route lifecycle override matched against request method and path. */
export interface RouteLifecycleRule {
  /** Optional HTTP method (case-insensitive). Matches all methods when omitted. */
  method?: string;
  /** Exact path string (ignoring query string) or regular expression. */
  path: string | RegExp;
  lifecycle: ApiLifecycleMetadata;
}

/** Optional configuration passed to {@link apiVersionMiddleware}. */
export interface ApiVersionMiddlewareOptions {
  versionLifecycle?: Partial<Record<ApiVersion, ApiLifecycleMetadata>>;
  routeLifecycles?: readonly RouteLifecycleRule[];
  /**
   * When true, requests matching a `sunset` lifecycle return HTTP 410 Gone
   * with deprecation/sunset headers and a structured error envelope.
   * Defaults to false (emit headers without altering responses).
   */
  enforceSunset?: boolean;
}

/** Default lifecycle metadata for supported API versions. */
export const API_VERSION_LIFECYCLE: Readonly<Record<ApiVersion, ApiLifecycleMetadata>> = {
  v1: { status: "active" },
  v2: { status: "active" },
};

/** Default per-route lifecycle overrides (none deprecated currently). */
export const DEFAULT_ROUTE_LIFECYCLES: readonly RouteLifecycleRule[] = [];

/**
 * Parse the API version from the Accept header.
 *
 * Supports:
 *  - application/vnd.waffle.v1+json → "v1"
 *  - application/vnd.waffle.v2+json → "v2"
 *  - application/json → DEFAULT_API_VERSION
 *  - (no header) → DEFAULT_API_VERSION
 *
 * @param acceptHeader - The Accept header value
 * @returns Parsed API version, or default if not specified
 */
export function parseApiVersion(acceptHeader: string | undefined): ApiVersion {
  if (!acceptHeader) return DEFAULT_API_VERSION;

  const match = /application\/vnd\.waffle\.v(\d+)\+json/.exec(acceptHeader);
  if (!match) return DEFAULT_API_VERSION;

  const versionNum = match[1];
  const version = `v${versionNum}` as ApiVersion;

  // Validate that the version is supported
  if (version !== "v1" && version !== "v2") {
    return DEFAULT_API_VERSION;
  }

  return version;
}

/**
 * Build standard machine-readable deprecation and sunset HTTP headers for a
 * lifecycle entry.
 *
 * Returns an empty object for `active` endpoints so active traffic never
 * receives misleading deprecation metadata.
 */
export function buildDeprecationHeaders(
  meta: ApiLifecycleMetadata,
): Record<string, string> {
  if (meta.status === "active") {
    return {};
  }

  const headers: Record<string, string> = {};

  // RFC 9745 Deprecation header: `@<unix-seconds>` when a valid date is set,
  // otherwise `"true"`.
  if (meta.deprecatedAt) {
    const deprecatedMs = Date.parse(meta.deprecatedAt);
    headers["Deprecation"] = Number.isFinite(deprecatedMs)
      ? `@${Math.floor(deprecatedMs / 1000)}`
      : "true";
  } else {
    headers["Deprecation"] = "true";
  }

  // RFC 8594 Sunset header: IMF-fixdate HTTP date string when valid.
  if (meta.sunsetAt) {
    const sunsetMs = Date.parse(meta.sunsetAt);
    if (Number.isFinite(sunsetMs)) {
      headers["Sunset"] = new Date(sunsetMs).toUTCString();
    }
  }

  // RFC 8288 Link header relations for automated clients.
  const links: string[] = [];
  if (meta.deprecationUrl) {
    links.push(`<${meta.deprecationUrl}>; rel="deprecation"`);
  }
  if (meta.successor) {
    links.push(`<${meta.successor}>; rel="successor-version"`);
  }
  if (links.length > 0) {
    headers["Link"] = links.join(", ");
  }

  // Legacy headers documented in coordinator/docs/API_VERSIONING.md.
  headers["X-Api-Deprecated"] = meta.sunsetAt ?? "true";
  if (meta.message) {
    headers["X-Api-Warning"] = meta.message;
  }

  return headers;
}

/** Apply lifecycle deprecation headers to an Express response (no-op for active). */
export function applyLifecycleHeaders(res: Response, meta: ApiLifecycleMetadata): void {
  const headers = buildDeprecationHeaders(meta);
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value);
  }
}

function matchesRouteRule(req: Request, rule: RouteLifecycleRule): boolean {
  if (rule.method && rule.method.toUpperCase() !== req.method.toUpperCase()) {
    return false;
  }
  const pathname = req.path || (req.originalUrl ?? "").split("?")[0] || "";
  if (typeof rule.path === "string") {
    return pathname === rule.path;
  }
  const regex =
    rule.path.global || rule.path.sticky
      ? new RegExp(rule.path.source, rule.path.flags.replace(/[gy]/g, ""))
      : rule.path;
  return regex.test(pathname);
}

/** Resolve the effective lifecycle metadata for an incoming request. */
export function resolveRequestLifecycle(
  req: Request,
  version: ApiVersion,
  options: ApiVersionMiddlewareOptions = {},
): ApiLifecycleMetadata {
  const routeRules = options.routeLifecycles ?? DEFAULT_ROUTE_LIFECYCLES;
  for (const rule of routeRules) {
    if (matchesRouteRule(req, rule)) {
      return rule.lifecycle;
    }
  }
  return (
    options.versionLifecycle?.[version] ??
    API_VERSION_LIFECYCLE[version] ??
    { status: "active" }
  );
}

/**
 * Middleware: extract API version from Accept header, attach version and
 * lifecycle metadata to `req`, emit `X-API-Version` and any applicable
 * deprecation/sunset headers, and optionally enforce `410 Gone` for sunset
 * endpoints. Successful response bodies are never modified.
 *
 * Usage:
 *   app.use(apiVersionMiddleware());
 *   // In route handlers:
 *   const version = req.apiVersion; // "v1" | "v2"
 */
export function apiVersionMiddleware(options: ApiVersionMiddlewareOptions = {}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const version = parseApiVersion(req.get("Accept"));
    const lifecycle = resolveRequestLifecycle(req, version, options);
    (req as any).apiVersion = version;
    (req as any).apiLifecycle = lifecycle;

    res.setHeader("X-API-Version", version);
    applyLifecycleHeaders(res, lifecycle);

    if (lifecycle.status === "sunset" && options.enforceSunset) {
      res.status(410).json({
        error: "endpoint_sunset",
        message:
          lifecycle.message ??
          "This API endpoint has been sunset and is no longer available",
        sunsetAt: lifecycle.sunsetAt ?? null,
        successor: lifecycle.successor ?? null,
      });
      return;
    }

    next();
  };
}

/**
 * Get the API version from a request object.
 *
 * @param req - Express request
 * @returns API version (attached by middleware)
 */
export function getApiVersion(req: Request): ApiVersion {
  return (req as any).apiVersion ?? DEFAULT_API_VERSION;
}

/**
 * Get the resolved lifecycle metadata from a request object.
 *
 * @param req - Express request
 * @returns Lifecycle metadata (attached by middleware)
 */
export function getApiLifecycle(req: Request): ApiLifecycleMetadata {
  return (req as any).apiLifecycle ?? { status: "active" };
}

/**
 * Versioned response transformer: adapts response data to the requested version.
 *
 * Usage:
 *   const data = buildOrderResponse(order);
 *   const versioned = versionResponse(req, data, {
 *     v1: (d) => ({ ...d, oldField: d.newField }),
 *     v2: (d) => d,
 *   });
 *   res.json(versioned);
 *
 * @param req - Express request (to extract version)
 * @param data - Response data (version-agnostic)
 * @param transformers - Version-specific transformers
 * @returns Transformed data for the requested version
 */
export function versionResponse<T>(
  req: Request,
  data: T,
  transformers: Partial<Record<ApiVersion, (data: T) => unknown>>
): unknown {
  const version = getApiVersion(req);
  const transformer = transformers[version];

  if (!transformer) {
    // No transformer for this version — return data as-is
    return data;
  }

  return transformer(data);
}

/**
 * Versioned order response shape.
 *
 * V1: Current shape (see orders.ts serialiseOrder)
 * V2: (future) Adds export-friendly fields, renames some fields for consistency
 */
export interface OrderResponseV1 {
  id: string;
  direction: string;
  status: string;
  isRefundable: boolean;
  hashlock: string;
  src: {
    chain: string;
    address: string;
    asset: string;
    amount: string;
    safetyDeposit: string;
    orderId: string | null;
    lockTx: string | null;
    lockBlock: number | null;
    timelock: number | null;
  };
  dst: {
    chain: string;
    address: string;
    asset: string;
    amount: string;
    orderId: string | null;
    lockTx: string | null;
    lockBlock: number | null;
    timelock: number | null;
  };
  secret: {
    revealed: boolean;
    preimage: string | null;
    revealedTx: string | null;
  };
  resolver: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * V2 adds:
 *  - archivedAt (soft-delete timestamp)
 *  - lifecycle state (enriched status with completion percentage)
 *  - fee breakdown (separate safety deposit from amounts)
 */
export interface OrderResponseV2 extends OrderResponseV1 {
  archivedAt: number | null;
  lifecycle: {
    state: string;
    completionPercent: number;
  };
  fees: {
    srcSafetyDeposit: string;
  };
}

/**
 * Transform an order response from internal shape to V1 API shape.
 * This is the identity transform (V1 matches current internal shape).
 */
export function toOrderV1(order: OrderResponseV1): OrderResponseV1 {
  return order;
}

/**
 * Transform an order response from internal shape to V2 API shape.
 * Adds new fields, maintains backward compatibility.
 */
export function toOrderV2(order: OrderResponseV1): OrderResponseV2 {
  // Calculate lifecycle completion (simple heuristic for now)
  const completionPercent = calculateCompletionPercent(order.status);

  return {
    ...order,
    archivedAt: null, // Would be populated from order.archivedAt if available
    lifecycle: {
      state: order.status,
      completionPercent,
    },
    fees: {
      srcSafetyDeposit: order.src.safetyDeposit,
    },
  };
}

/**
 * Calculate order completion percentage based on status.
 * Simple heuristic: announced = 0%, src_locked = 33%, dst_locked = 66%, completed = 100%
 */
function calculateCompletionPercent(status: string): number {
  switch (status) {
    case "announced":
      return 0;
    case "src_locked":
      return 33;
    case "dst_locked":
      return 66;
    case "secret_revealed":
      return 90;
    case "completed":
      return 100;
    case "refunded":
    case "failed":
    case "expired":
      return 100; // Terminal states are "complete" (even if not successful)
    default:
      return 0;
  }
}
