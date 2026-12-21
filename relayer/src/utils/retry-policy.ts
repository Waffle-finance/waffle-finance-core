/**
 * Exponential backoff with jitter for RPC retries.
 *
 * Strategy:
 *   delay = min(maxMs, baseMs * 2^attempt) +- jitter
 *
 * The jitter spreads retries across time so a burst of failures doesn't
 * cause a thundering-herd of simultaneous reconnection attempts against
 * the same public RPC endpoint.
 *
 * This module is a thin adapter over the shared retry primitive
 * (`@shared/retry`). Relayer-specific option names (`baseDelayMs`,
 * `maxDelayMs`, `maxRetries`, `jitterFactor`, `onRetry`) are preserved so
 * existing callers keep working, while the retry mechanics (attempts,
 * jitter, cancellation, timeout, classification) live in the shared module.
 */

import {
  calculateBackoffDelay,
  retry as sharedRetry,
  RetryAbortError,
  RetryTimeoutError,
  type RetryPolicy,
} from '../../shared/retry';

export { RetryAbortError, RetryTimeoutError };

export interface RetryOptions {
  /** Base delay in ms (doubles each attempt). Defaults to 1_000. */
  baseDelayMs?: number;
  /** Hard cap on delay. Defaults to 30_000. */
  maxDelayMs?: number;
  /** Max retries before throwing. Defaults to 5. */
  maxRetries?: number;
  /** Jitter as fraction of the current delay (0 = no jitter, 0.2 = ┬▒20%). */
  jitterFactor?: number;
  /** Called before each retry attempt. Useful for logging. */
  onRetry?: (attempt: number, delayMs: number, error: Error) => void;
  /** Abort signal to cancel pending retries. */
  signal?: AbortSignal;
  /** Per-attempt timeout in ms. */
  timeoutMs?: number;
  /** Relayer-specific classification: return false to stop retrying. */
  isRetryable?: (error: Error) => boolean;
}

const DEFAULTS: Required<Omit<RetryOptions, 'signal' | 'timeoutMs' | 'isRetryable'>> = {
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  maxRetries: 5,
  jitterFactor: 0.2,
  onRetry: () => {},
};

/**
 * Calculate the delay for a given retry attempt.
 * Exported for testing ΓÇö callers should normally use `withRetry`.
 */
export function calculateDelay(
  attempt: number,
  baseMs: number,
  maxMs: number,
  jitterFactor: number = 0.2,
): number {
  return calculateBackoffDelay(attempt, {
    baseDelayMs: baseMs,
    maxDelayMs: maxMs,
    jitterFactor,
  });
}

/**
 * Translate relayer options into the shared retry policy.
 */
export function toRetryPolicy(options: RetryOptions = {}): RetryPolicy {
  const { baseDelayMs, maxDelayMs, maxRetries, jitterFactor, onRetry } = {
    ...DEFAULTS,
    ...options,
  };
  return {
    attempts: maxRetries + 1,
    baseDelayMs,
    maxDelayMs,
    jitterFactor,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    isRetryable: options.isRetryable,
    onRetry: (attempt, delayMs, error) => onRetry(attempt, delayMs, error),
  };
}

/**
 * Wrap an async function with exponential backoff retry logic.
 *
 * @example
 *   const data = await withRetry(() => provider.getBlockNumber(), { maxRetries: 3 });
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  return sharedRetry(fn, toRetryPolicy(options));
}