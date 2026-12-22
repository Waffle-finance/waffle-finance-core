/**
 * Request-origin validation middleware (#1311).
 *
 * Defense-in-depth for browser-facing mutation routes. Cross-site browser
 * mutations are rejected when the `Origin` header does not match a configured
 * allowlist. Server-to-service callers (cron, relayer, resolver, scripts)
 * that omit the `Origin` header are unaffected — origin checks are
 * independent of authorization.
 *
 * Configuration:
 *   COORDINATOR_ALLOWED_ORIGINS — comma-separated list of allowed origins
 *     (e.g. https://app.waffle.finance,https://localhost:5173). When empty or
 *     unset, origin validation is DISABLED (all origins allowed).
 *   COORDINATOR_ORIGIN_STRICT_MODE — when "true", requests with an `Origin`
 *     header that does not match the allowlist are rejected with 403.
 *     Requests without an `Origin` header are always allowed (server-to-service).
 *
 * Applied to browser-only mutation routes:
 *   POST /api/orders/announce
 *   POST /api/secrets/reveal
 *
 * Not applied to service-token routes (src-locked, dst-locked, admin/*)
 * which already require bearer authentication.
 */

import type { Request, Response, NextFunction } from "express";
import type { Logger } from "pino";

export interface OriginValidationOptions {
  allowedOrigins: ReadonlySet<string>;
  strictMode: boolean;
  log?: Logger;
}

/**
 * Load allowed origins from COORDINATOR_ALLOWED_ORIGINS env var.
 * Returns an empty set when unset (validation disabled).
 */
export function loadAllowedOrigins(): ReadonlySet<string> {
  const raw = process.env.COORDINATOR_ALLOWED_ORIGINS ?? "";
  const origins = raw
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
  return new Set(origins);
}

/**
 * Load strict mode from COORDINATOR_ORIGIN_STRICT_MODE.
 */
export function loadOriginStrictMode(): boolean {
  return process.env.COORDINATOR_ORIGIN_STRICT_MODE === "true";
}

/**
 * Express middleware factory for origin validation.
 *
 * When `allowedOrigins` is empty, validation is disabled and the middleware
 * is a pass-through.
 *
 * Decision logic:
 *   - No Origin header: ALLOW (server-to-service call, curl, etc.)
 *   - Origin in allowlist: ALLOW
 *   - Origin not in allowlist + strictMode: DENY 403
 *   - Origin not in allowlist + !strictMode: ALLOW with warn log
 */
export function originValidationMiddleware(opts: OriginValidationOptions) {
  return function originValidation(
    req: Request,
    res: Response,
    next: NextFunction
  ): void {
    // Validation disabled when no allowed origins are configured.
    if (opts.allowedOrigins.size === 0) {
      return next();
    }

    const origin = req.headers["origin"];
    if (!origin) {
      // No Origin header — server-to-service call or direct client. Allow.
      return next();
    }

    if (opts.allowedOrigins.has(origin)) {
      return next();
    }

    // Origin present but not in allowlist.
    const msg = `[origin] Rejected cross-origin request from ${origin} to ${req.method} ${req.originalUrl}`;
    if (opts.log) {
      opts.log.warn({ origin, route: req.originalUrl, method: req.method }, msg);
    } else {
      console.warn(msg);
    }

    if (opts.strictMode) {
      res.status(403).json({
        error: "forbidden",
        message: "Cross-origin request not allowed",
      });
      return;
    }

    // Non-strict mode: allow but log.
    return next();
  };
}
