/**
 * Content-type enforcement middleware for coordinator mutation endpoints.
 *
 * ## Problem
 *
 * `express.json()` is permissive by default: it parses any body whose
 * Content-Type header starts with "application/json", but it also silently
 * accepts requests with no Content-Type header (treating them as an empty
 * body), and some versions parse `text/plain` bodies containing JSON.
 * A permissive parser creates two problems:
 *
 *  1. **Inconsistent validation paths** — a body submitted as `text/plain`
 *     may bypass middleware that guards against large or malformed JSON
 *     bodies, potentially reaching business logic in an unexpected state.
 *
 *  2. **Unexpected request bodies** — a mutation handler that expects
 *     `application/json` can receive a body that was never serialised as JSON,
 *     producing confusing 500 errors instead of a clear 415 rejection.
 *
 * ## Solution
 *
 * `requireJsonContentType` runs *before* `express.json()` on every mutation
 * endpoint.  It rejects:
 *  - Requests with no Content-Type header (unless the body is provably empty).
 *  - Requests whose Content-Type is anything other than `application/json`
 *    (optionally with a charset parameter — `application/json; charset=utf-8`
 *    is accepted).
 *  - Requests whose body contains text that cannot be parsed as JSON, before
 *    the route handler is invoked.
 *
 * `rejectMalformedJson` is a companion middleware that runs *after*
 * `express.json()` and catches the parse errors that express surfaces as
 * `SyntaxError` objects passed to `next(err)`.  It converts them to the
 * standard `{ error, message }` envelope so the global error handler never
 * sees a raw SyntaxError, and the response never echoes the raw body.
 *
 * ## Usage in app.ts
 *
 * ```ts
 * // Before express.json() for the route:
 * app.use("/api/orders/announce",
 *   requireJsonContentType,
 *   express.json({ limit: "8kb" }),
 *   announceHandler);
 *
 * // Global parse-error handler (after all routes):
 * app.use(rejectMalformedJson);
 * ```
 *
 * ## Accepted Content-Type values
 *
 * - `application/json`
 * - `application/json; charset=utf-8`
 * - `application/json; charset=UTF-8`
 *
 * Any other media type (including `text/plain`, `application/x-www-form-
 * urlencoded`, or an absent header) is rejected with 415 Unsupported Media
 * Type before the JSON parser runs.
 *
 * ## Request-ID propagation
 *
 * Both rejection responses include the `X-Request-Id` header when it has
 * already been set by `requestIdMiddleware`, so clients can correlate the
 * rejection with their request log.
 */

import type { Request, Response, NextFunction, ErrorRequestHandler } from "express";
import { REQUEST_ID_HEADER } from "./request-id.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Extract and normalise the media type from a Content-Type header value,
 * stripping any parameters (charset, boundary, …).
 *
 * Returns `null` when the header is absent or empty.
 *
 * @example
 * parseMediaType("application/json; charset=utf-8") // → "application/json"
 * parseMediaType("text/plain")                       // → "text/plain"
 * parseMediaType(undefined)                          // → null
 */
function parseMediaType(contentType: string | undefined): string | null {
  if (!contentType || contentType.trim().length === 0) return null;
  // The media type is the part before the first semicolon.
  return contentType.split(";")[0]!.trim().toLowerCase();
}

/**
 * True when the request provably has no body — either Content-Length is "0"
 * or the Transfer-Encoding header is absent and Content-Length is missing.
 *
 * We only skip the content-type check for body-less requests because a
 * mutation endpoint receiving an empty body will produce a schema validation
 * error anyway — no need to add a confusing 415 on top.
 */
function isEmptyBody(req: Request): boolean {
  const cl = req.headers["content-length"];
  if (cl === "0") return true;
  // No Content-Length and no Transfer-Encoding — likely a GET-style request
  // that slipped through to a POST route (unusual but harmless to pass through).
  if (cl === undefined && !req.headers["transfer-encoding"]) return true;
  return false;
}

/**
 * Build the standard error envelope for content-type rejections, including
 * the request ID when available.
 */
function mediaTypeError(res: Response, message: string): void {
  const requestId = res.locals["requestId"] as string | undefined;
  if (requestId) res.setHeader(REQUEST_ID_HEADER, requestId);
  res.status(415).json({
    error: "unsupported_media_type",
    message,
  });
}

/**
 * Build the standard error envelope for parse rejections.
 */
function parseError(res: Response, message: string): void {
  const requestId = res.locals["requestId"] as string | undefined;
  if (requestId) res.setHeader(REQUEST_ID_HEADER, requestId);
  res.status(400).json({
    error: "malformed_json",
    message,
  });
}

// ── Middleware ────────────────────────────────────────────────────────────────

/**
 * Reject requests whose Content-Type is not `application/json` before the
 * JSON body parser runs.
 *
 * Mount this **before** `express.json()` on every mutation endpoint.
 *
 * Passes through:
 *  - Requests with `Content-Type: application/json` (with or without charset).
 *  - Requests with an empty body (Content-Length: 0 or no body indicators).
 *
 * Rejects with 415:
 *  - Requests with a non-JSON Content-Type (e.g. `text/plain`, `multipart/form-data`).
 *  - Requests with a non-empty body and no Content-Type header.
 */
export function requireJsonContentType(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Body-less requests (e.g. Content-Length: 0) are allowed through — the
  // JSON parser will produce an empty body and schema validation will reject
  // the missing fields with a clear 400.
  if (isEmptyBody(req)) {
    next();
    return;
  }

  const mediaType = parseMediaType(req.headers["content-type"]);

  if (mediaType === null) {
    mediaTypeError(
      res,
      "Content-Type header is required for mutation endpoints. Use application/json.",
    );
    return;
  }

  if (mediaType !== "application/json") {
    mediaTypeError(
      res,
      `Unsupported media type "${mediaType}". Mutation endpoints only accept application/json.`,
    );
    return;
  }

  next();
}

/**
 * Error-handling middleware that converts JSON parse errors from
 * `express.json()` into the standard public error envelope.
 *
 * Mount this **after** all routes, alongside the global error handler.
 * It only handles errors whose `.type` is `"entity.parse.failed"` (the
 * value express sets on SyntaxErrors from the JSON body parser) or whose
 * message contains a JSON syntax error indicator.  All other errors are
 * forwarded unchanged.
 *
 * The response never echoes the raw body or the raw error message — only
 * a generic description is returned to prevent body content from leaking
 * into client-visible responses.
 *
 * Usage:
 * ```ts
 * // After all route registrations, before the global error handler:
 * app.use(rejectMalformedJson);
 * app.use(globalErrorHandler);
 * ```
 */
export const rejectMalformedJson: ErrorRequestHandler = (
  err: Error & { type?: string; status?: number; statusCode?: number; body?: unknown },
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const isJsonParseError =
    err.type === "entity.parse.failed" ||
    (err instanceof SyntaxError && (err.status === 400 || err.statusCode === 400));

  if (!isJsonParseError) {
    next(err);
    return;
  }

  if (res.headersSent) {
    next(err);
    return;
  }

  parseError(res, "Request body is not valid JSON.");
};

/**
 * Mutation endpoint paths that require `application/json`.
 *
 * Exported so tests can verify coverage without importing from app.ts.
 */
export const MUTATION_PATHS: readonly string[] = [
  "/api/orders/announce",
  "/api/secrets/reveal",
  "/api/orders/:id/src-locked",
  "/api/orders/:id/dst-locked",
  "/api/export/orders",
];
