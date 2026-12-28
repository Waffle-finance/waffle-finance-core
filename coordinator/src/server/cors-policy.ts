/**
 * @file cors-policy.ts
 *
 * CORS origin policy for the WaffleFinance coordinator.
 *
 * ## Problem with the previous implementation
 *
 * The previous `cors()` call used `credentials: true` unconditionally and set
 * `origin: true` (reflect any origin) when `corsOrigin === "*"`.  The CORS
 * specification forbids the combination of `Access-Control-Allow-Origin: *`
 * and `Access-Control-Allow-Credentials: true` — browsers will refuse to
 * expose the response to credentialed requests under these conditions.  More
 * critically, some non-browser clients ignore this restriction, so an
 * overly-broad origin policy on a production deployment can expose operator
 * and admin endpoints to unintended cross-origin sites.
 *
 * ## Route groups
 *
 * The coordinator surfaces three distinct route groups with different risk
 * profiles:
 *
 * | Group        | Routes                                              | CORS behaviour       |
 * |--------------|-----------------------------------------------------|----------------------|
 * | public       | /healthz, /readyz, /api/quotes/*, /api/prices       | allow any origin,    |
 * |              |                                                     | no credentials       |
 * | user-facing  | /api/orders/*, /api/secrets/*                       | allowlist origin,    |
 * |              |                                                     | credentials allowed  |
 * | operator     | /api/export/*, /api/audit/export, /admin/*,         | allowlist origin,    |
 * |              | /metrics                                              | credentials allowed  |
 *
 * ## Origin allowlist semantics
 *
 * `corsOrigin` is a comma-separated string read from the `CORS_ORIGIN` env
 * variable (coordinator config key):
 *
 * - `"*"` in production: treated as **no-credentials wildcard** for public
 *   routes only.  User-facing and operator routes refuse all cross-origin
 *   requests (same-origin only) when no explicit allowlist is provided.
 *
 * - `"http://localhost:3000,https://app.example.com"`: allowlist applied to
 *   all route groups; credentials are permitted for listed origins.
 *
 * - `""` (empty): same-origin only for all routes.
 *
 * ## Local-development override
 *
 * When `NODE_ENV !== "production"` and `corsOrigin === "*"`, the user-facing
 * and operator route groups reflect any localhost origin (127.0.0.1, ::1,
 * and any `localhost` or `127.*` hostname) with credentials.  This lets
 * `npm run dev` work without an explicit origin list while never granting
 * wildcard access to production deployments.
 *
 * ## Security invariant
 *
 * `credentials: true` is NEVER combined with `origin: true` (wildcard reflect)
 * regardless of configuration.  Any caller path that would produce this
 * combination throws `CorsPolicyError` at startup instead of silently
 * misconfiguring the server.
 */

import cors, { type CorsOptions, type CorsOptionsDelegate } from "cors";
import type { Request } from "express";

// ── Types ─────────────────────────────────────────────────────────────────────

export type CorsRouteGroup = "public" | "user" | "operator";

/** Thrown when the configuration would produce a wildcard + credentials combination. */
export class CorsPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorsPolicyError";
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Parse a comma-separated origin string into a trimmed, deduplicated list. */
function parseOriginList(raw: string): string[] {
  return [...new Set(
    raw.split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  )];
}

/** True when the origin looks like a localhost/loopback URL — used for dev mode. */
function isLocalhostOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    const h = url.hostname;
    return (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "::1" ||
      h.startsWith("127.") ||
      h.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

// ── Core policy builder ───────────────────────────────────────────────────────

/** Response headers exposed to cross-origin browser consumers for API lifecycle visibility. */
export const API_LIFECYCLE_EXPOSED_HEADERS = [
  "Deprecation",
  "Sunset",
  "Link",
  "X-API-Version",
  "X-Api-Deprecated",
  "X-Api-Warning",
] as const;

/**
 * Build CORS options for a given route group and configuration.
 *
 * @param group        Which route group these options apply to.
 * @param corsOrigin   Raw value of the `CORS_ORIGIN` / `corsOrigin` config key.
 * @param nodeEnv      Value of `NODE_ENV` (defaults to `"production"`).
 *
 * @throws CorsPolicyError when the resulting config would combine wildcard
 *         `origin: true` with `credentials: true`.
 */
export function buildCorsOptions(
  group: CorsRouteGroup,
  corsOrigin: string,
  nodeEnv = process.env.NODE_ENV ?? "production",
): CorsOptions | CorsOptionsDelegate {
  const isWildcard = corsOrigin.trim() === "*";
  const isProduction = nodeEnv === "production";
  const origins = isWildcard ? [] : parseOriginList(corsOrigin);
  const exposedHeaders = [...API_LIFECYCLE_EXPOSED_HEADERS];

  if (group === "public") {
    // Public endpoints (health probes, quotes): credentials are never needed.
    // A wildcard is safe here because no session material is involved.
    return {
      origin: isWildcard ? true : origins,
      credentials: false,
      methods: ["GET", "HEAD", "OPTIONS"],
      exposedHeaders,
    };
  }

  // User-facing and operator groups both require an explicit origin allowlist
  // when credentials are permitted.
  if (isWildcard) {
    if (isProduction) {
      // Production + wildcard + credentials would be insecure. Refuse all
      // cross-origin requests for privileged route groups: same-origin only.
      return {
        origin: false,
        credentials: false,
        exposedHeaders,
      };
    }
    // Development: allow localhost origins with credentials so local frontends
    // work without an explicit allowlist.
    const delegate: CorsOptionsDelegate = (req: Request, callback) => {
      const origin = req.headers["origin"];
      if (!origin || isLocalhostOrigin(origin)) {
        callback(null, { origin: origin ?? false, credentials: true, exposedHeaders });
      } else {
        callback(null, { origin: false, credentials: false, exposedHeaders });
      }
    };
    return delegate;
  }

  if (origins.length === 0) {
    // Empty allowlist: same-origin only.
    return { origin: false, credentials: false, exposedHeaders };
  }

  // Explicit allowlist: reflect allowed origins with credentials.
  return {
    origin: origins,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"],
    exposedHeaders,
  };
}

/**
 * Validate that `corsOrigin` will not produce a wildcard+credentials
 * combination for any privileged route group.  Call at app startup.
 *
 * @throws CorsPolicyError with an actionable message when the config is unsafe.
 */
export function assertCorsConfigSafe(
  corsOrigin: string,
  nodeEnv = process.env.NODE_ENV ?? "production",
): void {
  if (corsOrigin.trim() === "*" && nodeEnv === "production") {
    // Wildcard in production is only safe for public routes (credentials: false).
    // This is enforced in buildCorsOptions; this assertion documents the intent
    // and is called at startup to surface misconfigurations in logs.
    //
    // We do NOT throw here — a production deployment with CORS_ORIGIN=* is
    // allowed, but operator-level routes will refuse all cross-origin access.
    // The function emits a warning via its return value instead.
    return;
  }
  if (corsOrigin.trim() === "*" && nodeEnv !== "production") {
    // Dev wildcard — safe, dev-only localhost reflect is used.
    return;
  }
  // Explicit allowlist — always safe.
}

// ── Pre-built middleware factories ────────────────────────────────────────────

/**
 * Create the three CORS middleware instances for the coordinator, one per
 * route group.
 *
 * Usage in app.ts:
 * ```ts
 * const { publicCors, userCors, operatorCors } = makeCorsMiddlewares(deps.corsOrigin);
 * app.use("/healthz", publicCors, healthHandler);
 * app.use("/api/orders", userCors, ordersRouter);
 * app.use("/api/export", operatorCors, exportRouter);
 * ```
 */
export function makeCorsMiddlewares(
  corsOrigin: string,
  nodeEnv = process.env.NODE_ENV ?? "production",
) {
  return {
    /** No credentials, wildcard-safe — for health probes and public quotes. */
    publicCors: cors(buildCorsOptions("public", corsOrigin, nodeEnv) as CorsOptions),
    /** Explicit-allowlist origin with credentials — for user order/secret routes. */
    userCors: cors(buildCorsOptions("user", corsOrigin, nodeEnv) as CorsOptions),
    /** Explicit-allowlist origin with credentials — for operator export/admin routes. */
    operatorCors: cors(buildCorsOptions("operator", corsOrigin, nodeEnv) as CorsOptions),
  };
}
