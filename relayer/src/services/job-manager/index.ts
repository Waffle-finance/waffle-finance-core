/**
 * @fileoverview Job Manager Module
 * @description Priority queue and concurrency control for relayer jobs.
 *
 * Priority levels:
 *   0 — live_settlement  (critical base priority)
 *   1 — recovery         (high)
 *   2 — cleanup / reconciliation (medium)
 *   3 — maintenance / batch      (low)
 *
 * Waiting jobs gain one priority level each minute, capped at level 0.
 * Equal effective priorities are ordered by createdAt, then stable job ID.
 */

export * from './IJobManagerService.js';
export { PriorityQueue } from './PriorityQueue.js';
export * from './priority-policy.js';
export * from './retry-backoff.js';
export { ConcurrencyLimiter } from './ConcurrencyLimiter.js';
export { ThreadPoolExecutor } from './ThreadPoolExecutor.js';
export {
  JobManagerService,
  globalJobManager,
  QueueFullError,
  DEFAULT_MAX_QUEUE_DEPTH,
  DEFAULT_MAX_RETAINED_JOBS,
} from './JobManagerService.js';
export type { JobExecutor, JobManagerOptions } from './JobManagerService.js';
export * from './metrics.js';
