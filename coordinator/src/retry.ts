// src/retry.ts
/**
 * Retry utilities for coordinator startup and runtime dependency checks.
 *
 * Re-exports the shared retry implementation from @wafflefinance/sdk with
 * coordinator-specific policies and the FatalStartupError class.
 */

import {
  retryAsync as retryAsyncBase,
  type RetryPolicy,
} from "@wafflefinance/sdk/shared-utils";

export type { RetryPolicy };

// ── FatalStartupError ────────────────────────────────────────────────────────

/**
 * Throw a FatalStartupError to signal that a startup failure is NOT
 * recoverable and should not be retried. Examples: bad database URL format,
 * schema version mismatch, missing required environment variables.
 *
 * The coordinator's `retryAsync` wrapper propagates these immediately without
 * waiting for the backoff delay or consuming remaining attempts.
 */
export class FatalStartupError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "FatalStartupError";
  }
}

/**
 * Thrown when a `retryAsync` call is cancelled via `RetryOptions.signal`.
 * Distinguishable from both `FatalStartupError` and ordinary exhaustion.
 */
export class RetryCancelledError extends Error {
  constructor(message = "Retry cancelled via AbortSignal") {
    super(message);
    this.name = "RetryCancelledError";
  }
}

// ── RetryOptions ─────────────────────────────────────────────────────────────

export interface RetryOptions {
  /** Maximum number of attempts (including the first try). Default: 5. */
  maxAttempts?: number;
  /** Base delay in ms before the first retry. Default: 500. */
  baseDelayMs?: number;
  /** Maximum delay cap in ms between retries. Default: 30 000. */
  maxDelayMs?: number;
  /** Add random jitter up to this many ms. Default: 200. */
  jitterMs?: number;
  /**
   * Optional provider-supplied retry-after hint (ms). When present, the delay
   * before the next attempt is at least this value, but never exceeds
   * `maxDelayMs`. Used for Solana RPC 429 responses that carry a retry-after
   * header or JSON-RPC error data.
   */
  retryAfterMs?: number;
  /**
   * Return false to bypass further retries and rethrow the error immediately.
   * Use this to short-circuit on errors you know are not worth retrying
   * (e.g. schema version mismatches, bad credentials).
   *
   * FatalStartupError instances are always treated as non-retryable regardless
   * of this predicate.
   */
  shouldRetry?: (err: unknown) => boolean;
  /**
   * Called after each failed attempt (before the delay sleep).
   * Useful for emitting structured log entries with attempt / delay context.
   */
  onRetry?: (opts: { attempt: number; maxAttempts: number; delayMs: number; err: unknown }) => void;
  /**
   * Optional AbortSignal. When aborted, the retry loop stops promptly and
   * rejects with a `RetryCancelledError` (distinguishable from a transient
   * error and from exhaustion). An already-aborted signal causes an immediate
   * rejection before the first attempt.
   */
  signal?: AbortSignal;
}

// ── retryAsync ───────────────────────────────────────────────────────────────

/**
 * Execute `fn` with exponential backoff and jitter.
 *
 * - FatalStartupError is always re-thrown immediately (no delay, no retry).
 * - `opts.shouldRetry` is consulted on every failure; returning false also
 *   causes an immediate re-throw so callers retain full control.
 * - Structured retry metadata is surfaced via `opts.onRetry` so the caller
 *   can emit context-rich log entries.
 */
/** Coordinator-specific operational defaults, kept explicit at the call site. */
export const COORDINATOR_RETRY_DEFAULTS = {
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  jitterMs: 200,
} as const;

/**
 * Classification adapter: maps coordinator error semantics onto the shared
 * retry primitive's `shouldRetry` predicate.
 */
export function createCoordinatorShouldRetry(
  userShouldRetry?: (err: unknown) => boolean
): (err: unknown, attempt: number) => boolean {
  return (err: unknown, _attempt: number): boolean => {
    if (err instanceof FatalStartupError) return false;
    if (err instanceof RetryCancelledError) return false;
    if (userShouldRetry && !userShouldRetry(err)) return false;
    return true;
  };
}

export async function retryAsync<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {}
): Promise<T> {
  const {
    shouldRetry: userShouldRetry,
    onRetry,
    signal,
    maxAttempts = COORDINATOR_RETRY_DEFAULTS.maxAttempts,
    baseDelayMs = COORDINATOR_RETRY_DEFAULTS.baseDelayMs,
    maxDelayMs = COORDINATOR_RETRY_DEFAULTS.maxDelayMs,
    jitterMs = COORDINATOR_RETRY_DEFAULTS.jitterMs,
  } = opts;

  // Reject immediately if the caller provided an already-aborted signal.
  if (signal?.aborted) throw new RetryCancelledError();

  const shouldRetry = createCoordinatorShouldRetry(userShouldRetry);

  // Provider retry-after guidance is honored but bounded by maxDelayMs so a
  // misbehaving provider cannot stall replay indefinitely.
  const boundedRetryAfterMs =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(retryAfterMs, maxDelayMs)
      : undefined;

  return retryAsyncBase(fn, {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    jitterMs,
    shouldRetry,
    onRetry: onRetry
      ? ({ attempt, delayMs, err }) => {
          // Surface abort mid-retry: throw RetryCancelledError synchronously
          // from inside onRetry so the base retryAsync propagates it.
          if (signal?.aborted) throw new RetryCancelledError();
          const effectiveDelayMs =
            boundedRetryAfterMs !== undefined
              ? Math.min(Math.max(delayMs, boundedRetryAfterMs), maxDelayMs)
              : delayMs;
          onRetry({ attempt, maxAttempts, delayMs: effectiveDelayMs, err });
        }
      : signal
        ? ({ attempt, delayMs, err: _err }) => {
            if (signal.aborted) throw new RetryCancelledError();
          }
        : undefined,
  });
}

// ── Solana RPC rate-limit helpers ────────────────────────────────────────────

/**
 * Extract a retry-after delay (in ms) from a Solana RPC error, if present.
 *
 * Recognizes:
 * - `err.retryAfterMs` (number, ms)
 * - `err.retryAfter` (number seconds or ms; numbers < 1000 treated as seconds)
 * - `err.headers["retry-after"]` (seconds, per HTTP spec)
 * - JSON-RPC error data `{ retryAfter: <seconds> }`
 *
 * Returns `undefined` when no guidance is available.
 */
export function extractRetryAfterMs(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as Record<string, unknown>;

  const fromMs = e.retryAfterMs;
  if (typeof fromMs === "number" && Number.isFinite(fromMs) && fromMs > 0) return fromMs;

  const fromRetryAfter = e.retryAfter;
  if (typeof fromRetryAfter === "number" && Number.isFinite(fromRetryAfter) && fromRetryAfter > 0) {
    return fromRetryAfter < 1000 ? fromRetryAfter * 1000 : fromRetryAfter;
  }

  const headers = e.headers as Record<string, unknown> | undefined;
  if (headers && typeof headers === "object") {
    const raw = headers["retry-after"] ?? headers["Retry-After"];
    const parsed = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return parsed * 1000;
  }

  const data = e.data as Record<string, unknown> | undefined;
  if (data && typeof data === "object") {
    const raw = data.retryAfter;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw * 1000;
  }

  return undefined;
}

/**
 * Detect whether an error represents a Solana RPC rate-limit (HTTP 429 or
 * JSON-RPC -32005 "node is behind"/rate-limit style responses).
 */
export function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  if (e.status === 429 || e.statusCode === 429) return true;
  if (typeof e.code === "number" && e.code === 429) return true;
  if (typeof e.code === "number" && e.code === -32005) return true;
  const message = typeof e.message === "string" ? e.message.toLowerCase() : "";
  return message.includes("429") || message.includes("rate limit") || message.includes("too many requests");
}

/**
 * Convenience wrapper for Solana RPC calls: retries 429 responses honoring
 * provider retry-after guidance (bounded by `maxDelayMs`) and exposes the
 * rate-limit condition via `onRateLimit`.
 */
export async function retrySolanaRpc<T>(
  fn: () => Promise<T>,
  opts: RetryOptions & {
    onRateLimit?: (info: { attempt: number; retryAfterMs?: number; err: unknown }) => void;
  } = {}
): Promise<T> {
  const { onRateLimit, ...rest } = opts;
  let attempt = 0;
  return retryAsync(async () => {
    attempt += 1;
    try {
      return await fn();
    } catch (err) {
      if (isRateLimitError(err)) {
        const retryAfterMs = extractRetryAfterMs(err);
        onRateLimit?.({ attempt, retryAfterMs, err });
        // Attach guidance so the outer retry loop can honor it.
        if (retryAfterMs !== undefined) {
          (rest as RetryOptions).retryAfterMs = retryAfterMs;
        }
      }
      throw err;
    }
  }, rest);
}
