/**
 * Shared retry utilities with exponential backoff and jitter.
 *
 * This module consolidates retry logic used across packages to ensure
 * consistent behavior and reduce maintenance cost.
 *
 * Retryability contract for SDK transaction failures:
 * - `retry_safe` errors (e.g. RPC timeouts, transient network failures) may be
 *   retried directly.
 * - `requires_status_lookup` errors (ambiguous outcomes such as a submitted but
 *   unconfirmed transaction) must NOT be retried blindly; callers must first
 *   look up the transaction status before deciding to resubmit.
 * - `terminal_user_error` errors (e.g. wallet rejection, contract rejection)
 *   are not retryable and should be surfaced to the user.
 *
 * Use {@link isRetrySafeError} inside a `RetryPolicy.shouldRetry` callback to
 * enforce this contract consistently across chain adapters.
 */

export interface RetryPolicy {
  /** Maximum number of attempts (including the first try). Default: 5. */
  maxAttempts?: number;
  /** Base delay in ms before the first retry. Default: 500. */
  baseDelayMs?: number;
  /** Maximum delay cap in ms between retries. Default: 30000. */
  maxDelayMs?: number;
  /** Add random jitter up to this many ms. Default: 200. */
  jitterMs?: number;
  /**
   * Multiplicative jitter factor in [0, 1] applied to the computed backoff
   * (e.g. 0.2 => delay is randomized within ±20%). Mutually exclusive with
   * `jitterMs`; when both are provided, `jitterMs` takes precedence.
   */
  jitterFactor?: number;
  /**
   * Per-attempt timeout in ms. When exceeded, the attempt is aborted and a
   * `RetryTimeoutError` is treated as the attempt failure (subject to
   * `shouldRetry`/`classify`). Default: no timeout.
   */
  timeoutMs?: number;
  /**
   * Cancellation signal. When aborted, retries stop immediately and the
   * abort reason (or a `RetryAbortError`) is thrown. The signal is also
   * forwarded to `fn` so in-flight work can be cancelled.
   */
  signal?: AbortSignal;
  /**
   * Return false to bypass further retries and rethrow the error immediately.
   * Use this to short-circuit on errors you know are not worth retrying.
   */
  shouldRetry?: (err: unknown, attempt: number) => boolean;
  /**
   * Error-classification hook. Return `"retry"` to retry, `"stop"` to rethrow
   * immediately, or `"exhaust"` to stop retrying and throw the error as if
   * attempts were exhausted. Takes precedence over `shouldRetry` when both
   * are provided.
   */
  classify?: (err: unknown, attempt: number) => RetryClassification;
  /**
   * Called after each failed attempt (before the delay sleep).
   * Useful for emitting structured log entries with attempt / delay context.
   */
  onRetry?: (meta: {
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    err: unknown;
  }) => void;
}

export type RetryClassification = "retry" | "stop" | "exhaust";

/** Error thrown when a single attempt exceeds `timeoutMs`. */
export class RetryTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly attempt: number;

  constructor(timeoutMs: number, attempt: number) {
    super(`Attempt ${attempt} timed out after ${timeoutMs}ms`);
    this.name = "RetryTimeoutError";
    this.timeoutMs = timeoutMs;
    this.attempt = attempt;
  }
}

/** Error thrown when retries are cancelled via `AbortSignal`. */
export class RetryAbortError extends Error {
  readonly reason: unknown;

  constructor(reason?: unknown) {
    super("Retry operation was aborted");
    this.name = "RetryAbortError";
    this.reason = reason;
  }
}

/** Context passed to the retried function. */
export interface RetryAttemptContext {
  /** 1-based attempt number. */
  attempt: number;
  /** Signal that aborts when the policy signal aborts or the attempt times out. */
  signal?: AbortSignal;
}
======

<<<<<<< SEARCH
export async function retryAsync<T>(
  fn: () => Promise<T>,
  policy: RetryPolicy = {}
): Promise<T> {
  const {
    maxAttempts = 5,
    baseDelayMs = 500,
    maxDelayMs = 30_000,
    jitterMs = 200,
    shouldRetry,
    onRetry,
  } = policy;

  validateRetryPolicy({ maxAttempts, baseDelayMs, maxDelayMs, jitterMs });

  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;

      // Check if caller wants to short-circuit
      if (shouldRetry && !shouldRetry(err, attempt)) {
        throw err;
      }

      // Exhausted all attempts
      if (attempt >= maxAttempts) {
        throw err;
      }

      const delayMs = calculateBackoff(attempt, baseDelayMs, maxDelayMs, jitterMs);

      onRetry?.({ attempt, maxAttempts, delayMs, err });

      await sleep(delayMs);
    }
  }
}
=======
export async function retryAsync<T>(
  fn: (ctx: RetryAttemptContext) => Promise<T>,
  policy: RetryPolicy = {}
): Promise<T> {
  const {
    maxAttempts = 5,
    baseDelayMs = 500,
    maxDelayMs = 30_000,
    jitterMs = 200,
    jitterFactor,
    timeoutMs,
    signal,
    shouldRetry,
    classify,
    onRetry,
  } = policy;

  validateRetryPolicy({ maxAttempts, baseDelayMs, maxDelayMs, jitterMs, jitterFactor, timeoutMs });

  if (signal?.aborted) {
    throw new RetryAbortError(signal.reason);
  }

  let attempt = 0;

  while (true) {
    attempt++;

    try {
      return await runAttempt(fn, attempt, timeoutMs, signal);
    } catch (err) {
      // Cancellation always wins over retry classification.
      if (signal?.aborted) {
        throw new RetryAbortError(signal.reason);
      }

      const decision = classifyError(err, attempt, classify, shouldRetry);

      if (decision === "stop") {
        throw err;
      }

      // Exhausted all attempts (or classifier requested exhaustion)
      if (decision === "exhaust" || attempt >= maxAttempts) {
        throw err;
      }

      const delayMs = calculateBackoff(
        attempt,
        baseDelayMs,
        maxDelayMs,
        jitterMs,
        jitterFactor
      );

      onRetry?.({ attempt, maxAttempts, delayMs, err });

      await sleep(delayMs, signal);
    }
  }
}

/**
 * Run a single attempt, applying an optional per-attempt timeout and
 * forwarding cancellation to the caller's function.
 */
async function runAttempt<T>(
  fn: (ctx: RetryAttemptContext) => Promise<T>,
  attempt: number,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined
): Promise<T> {
  if (timeoutMs === undefined) {
    return await fn({ attempt, signal });
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeoutErr = new RetryTimeoutError(timeoutMs, attempt);
      controller.abort(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn({ attempt, signal: controller.signal }), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Resolve the retry decision for a failed attempt.
 */
function classifyError(
  err: unknown,
  attempt: number,
  classify: RetryPolicy["classify"],
  shouldRetry: RetryPolicy["shouldRetry"]
): RetryClassification {
  if (classify) {
    return classify(err, attempt);
  }
  if (shouldRetry && !shouldRetry(err, attempt)) {
    return "stop";
  }
  return "retry";
}
======

<<<<<<< SEARCH
function calculateBackoff(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterMs: number
): number {
  const expBackoff = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
  const jitter = Math.floor(Math.random() * jitterMs);
  return expBackoff + jitter;
}

/**
 * Sleep for the specified duration.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validate retry policy parameters.
 */
function validateRetryPolicy(policy: {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterMs: number;
}): void {
  const { maxAttempts, baseDelayMs, maxDelayMs, jitterMs } = policy;

  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }

  if (baseDelayMs < 0) {
    throw new RangeError(`baseDelayMs must be non-negative, got ${baseDelayMs}`);
  }

  if (maxDelayMs < 0) {
    throw new RangeError(`maxDelayMs must be non-negative, got ${maxDelayMs}`);
  }

  if (jitterMs < 0) {
    throw new RangeError(`jitterMs must be non-negative, got ${jitterMs}`);
  }
}
=======
function calculateBackoff(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterMs: number,
  jitterFactor?: number
): number {
  const expBackoff = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);

  if (jitterFactor !== undefined && jitterMs === 0) {
    const spread = expBackoff * jitterFactor;
    // Randomize within [expBackoff - spread, expBackoff + spread], clamped at 0.
    const offset = (Math.random() * 2 - 1) * spread;
    return Math.max(0, Math.round(expBackoff + offset));
  }

  const jitter = Math.floor(Math.random() * jitterMs);
  return expBackoff + jitter;
}

/**
 * Sleep for the specified duration, rejecting early if the signal aborts.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new RetryAbortError(signal.reason));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RetryAbortError(signal?.reason));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Validate retry policy parameters.
 */
function validateRetryPolicy(policy: {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterMs: number;
  jitterFactor?: number;
  timeoutMs?: number;
}): void {
  const { maxAttempts, baseDelayMs, maxDelayMs, jitterMs, jitterFactor, timeoutMs } = policy;

  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }

  if (baseDelayMs < 0) {
    throw new RangeError(`baseDelayMs must be non-negative, got ${baseDelayMs}`);
  }

  if (maxDelayMs < 0) {
    throw new RangeError(`maxDelayMs must be non-negative, got ${maxDelayMs}`);
  }

  if (jitterMs < 0) {
    throw new RangeError(`jitterMs must be non-negative, got ${jitterMs}`);
  }

  if (jitterFactor !== undefined && (jitterFactor < 0 || jitterFactor > 1)) {
    throw new RangeError(`jitterFactor must be between 0 and 1, got ${jitterFactor}`);
  }

  if (timeoutMs !== undefined && timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be positive, got ${timeoutMs}`);
  }
}

/**
 * Execute `fn` with exponential backoff and jitter.
 *
 * Returns the result on success or throws the last error after exhausting all attempts.
 */
export async function retryAsync<T>(
  fn: () => Promise<T>,
  policy: RetryPolicy = {}
): Promise<T> {
  const {
    maxAttempts = 5,
    baseDelayMs = 500,
    maxDelayMs = 30_000,
    jitterMs = 200,
    shouldRetry,
    onRetry,
  } = policy;

  validateRetryPolicy({ maxAttempts, baseDelayMs, maxDelayMs, jitterMs });

  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;

      // Check if caller wants to short-circuit
      if (shouldRetry && !shouldRetry(err, attempt)) {
        throw err;
      }

      // Exhausted all attempts
      if (attempt >= maxAttempts) {
        throw err;
      }

      const delayMs = calculateBackoff(attempt, baseDelayMs, maxDelayMs, jitterMs);

      onRetry?.({ attempt, maxAttempts, delayMs, err });

      await sleep(delayMs);
    }
  }
}

/**
 * Synchronous retry for operations that don't need async.
 *
 * @param fn Function to retry
 * @param policy Retry policy
 */
export function retrySync<T>(
  fn: () => T,
  policy: RetryPolicy = {}
): T {
  const {
    maxAttempts = 5,
    shouldRetry,
    onRetry,
  } = policy;

  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }

  let attempt = 0;
  let lastErr: unknown;

  while (attempt < maxAttempts) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      attempt++;

      if (shouldRetry && !shouldRetry(err, attempt)) {
        throw err;
      }

      if (attempt >= maxAttempts) {
        throw err;
      }

      // For sync operations, we just track attempts without sleeping
      onRetry?.({ attempt, maxAttempts, delayMs: 0, err });
    }
  }

  throw lastErr;
}

/**
 * Calculate exponential backoff delay with jitter.
 */
function calculateBackoff(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterMs: number
): number {
  const expBackoff = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
  const jitter = Math.floor(Math.random() * jitterMs);
  return expBackoff + jitter;
}

/**
 * Sleep for the specified duration.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validate retry policy parameters.
 */
function validateRetryPolicy(policy: {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterMs: number;
}): void {
  const { maxAttempts, baseDelayMs, maxDelayMs, jitterMs } = policy;

  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }

  if (baseDelayMs < 0) {
    throw new RangeError(`baseDelayMs must be non-negative, got ${baseDelayMs}`);
  }

  if (maxDelayMs < 0) {
    throw new RangeError(`maxDelayMs must be non-negative, got ${maxDelayMs}`);
  }

  if (jitterMs < 0) {
    throw new RangeError(`jitterMs must be non-negative, got ${jitterMs}`);
  }
}

/**
 * Retryability classification for SDK transaction failures.
 */
export type RetryabilityClass =
  | "retry_safe"
  | "requires_status_lookup"
  | "terminal_user_error";

/**
 * Minimal shape of an HTLCError-like error carrying a retryability class.
 */
export interface RetryabilityCarrier {
  retryability?: RetryabilityClass;
  code?: string;
}

/**
 * Determine whether an error is safe to retry without a status check.
 *
 * Returns `true` only for errors classified as `retry_safe`. Returns `false`
 * for `terminal_user_error` and `requires_status_lookup` errors, forcing a
 * status lookup before any retry for ambiguous transaction outcomes. Unknown
 * errors are treated as not retry-safe.
 */
export function isRetrySafeError(err: unknown): boolean {
  if (err === null || typeof err !== "object") {
    return false;
  }
  const retryability = (err as RetryabilityCarrier).retryability;
  return retryability === "retry_safe";
}

/**
 * Common retry policies for different scenarios.
 */
export const RetryPolicies = {
  /** Fast retry for real-time operations (3 attempts, 100ms base, 5s max) */
  fast: {
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 5_000,
    jitterMs: 50,
  } as RetryPolicy,

  /** Standard retry for most operations (5 attempts, 500ms base, 30s max) */
  standard: {
    maxAttempts: 5,
    baseDelayMs: 500,
    maxDelayMs: 30_000,
    jitterMs: 200,
  } as RetryPolicy,

  /** Aggressive retry for critical operations (10 attempts, 1s base, 60s max) */
  aggressive: {
    maxAttempts: 10,
    baseDelayMs: 1_000,
    maxDelayMs: 60_000,
    jitterMs: 500,
  } as RetryPolicy,

  /** Network-specific retry (handles timeouts and transient failures) */
  network: {
    maxAttempts: 5,
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
    jitterMs: 500,
    shouldRetry: (err: unknown) => {
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      return (
        msg.includes("timeout") ||
        msg.includes("network") ||
        msg.includes("econnreset") ||
        msg.includes("econnrefused") ||
        msg.includes("etimedout")
      );
    },
  } as RetryPolicy,
} as const;
