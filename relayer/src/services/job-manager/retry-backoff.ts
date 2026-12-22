import { createHash } from 'node:crypto';
import { defaultClassifier, type FaultClass } from '../../utils/retry-engine.js';
import {
  ethRpcClassifier,
  horizonClassifier,
} from '../settlement-retry-policy.js';
import type { Job } from './IJobManagerService.js';

export const JOB_RETRY_BASE_DELAY_MS = 1_000;
export const JOB_RETRY_MAX_DELAY_MS = 30_000;
export const JOB_RETRY_JITTER_FACTOR = 0.2;
export const JOB_RETRY_STATE_RESET_MS = 5 * 60_000;
export const MAX_JOB_RETRY_SCOPES = 1_000;

export interface ResolvedJobRetryScope {
  /** Internal key; never include this value in logs. */
  key: string;
  /** Sanitized chain label or `unscoped` when no safe chain was provided. */
  chain: string;
  /** Stable, one-way fingerprint; the raw provider value is never returned. */
  providerFingerprint?: string;
  kind: 'chain_provider' | 'job';
}

/**
 * Classify provider errors using the existing chain-specific fault rules.
 * Validation and malformed-input failures are terminal even when the generic
 * retry engine would otherwise treat an unknown error as transient.
 */
export function classifyJobFailure(error: unknown, chain?: string): FaultClass {
  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === 'string'
        ? error
        : '';

  if (
    error instanceof RangeError ||
    /validation|invalid (?:argument|input|parameter|configuration|address)|schema error/i.test(message)
  ) {
    return 'terminal';
  }

  const normalizedChain = chain?.trim().toLowerCase();
  const chainClass =
    normalizedChain === 'ethereum'
      ? ethRpcClassifier(error)
      : normalizedChain === 'stellar' || normalizedChain === 'soroban'
        ? horizonClassifier(error)
        : null;
  if (chainClass !== null) return chainClass;

  const status = readHttpStatus(error);
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return 'transient';
  }
  if (status >= 400) return 'terminal';

  return defaultClassifier(error);
}

/** Bounded exponential backoff using the retry engine's 20% jitter convention. */
export function calculateJobRetryDelay(
  failureCount: number,
  failureClass: FaultClass,
  random: () => number = Math.random,
): number {
  if (!Number.isInteger(failureCount) || failureCount < 1) {
    throw new RangeError('failureCount must be a positive integer');
  }
  if (failureClass === 'terminal') {
    throw new RangeError('terminal failures do not have a retry delay');
  }

  const exponential = Math.min(
    JOB_RETRY_MAX_DELAY_MS,
    JOB_RETRY_BASE_DELAY_MS * 2 ** (failureCount - 1),
  );
  const jitter = JOB_RETRY_JITTER_FACTOR * exponential * (random() * 2 - 1);
  const delay = Math.max(0, Math.round(exponential + jitter));
  const classifiedDelay = failureClass === 'confirmation_delay' ? delay * 3 : delay;
  return Math.min(JOB_RETRY_MAX_DELAY_MS, classifiedDelay);
}

/**
 * Resolve a job's shared backoff key. Jobs without an explicit chain scope
 * get an isolated key, so an unknown dependency cannot stall unrelated work.
 */
export function resolveJobRetryScope(
  job: Pick<Job, 'id' | 'retryScope'>,
): ResolvedJobRetryScope {
  const rawChain = job.retryScope?.chain.trim().toLowerCase();
  if (!rawChain || !/^[a-z0-9][a-z0-9:_-]{0,63}$/.test(rawChain)) {
    return { key: `job:${job.id}`, chain: 'unscoped', kind: 'job' };
  }

  const provider = job.retryScope?.provider?.trim();
  const providerFingerprint = provider
    ? createHash('sha256').update(provider).digest('hex').slice(0, 12)
    : undefined;
  const providerKey = providerFingerprint ?? 'default';

  return {
    key: `${rawChain}:provider:${providerKey}`,
    chain: rawChain,
    providerFingerprint,
    kind: 'chain_provider',
  };
}

function readHttpStatus(error: unknown): number {
  if (!error || typeof error !== 'object') return 0;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  const status = candidate.response?.status ?? candidate.status ?? candidate.statusCode;
  return typeof status === 'number' && Number.isInteger(status) ? status : 0;
}
