import type { Job, JobPriority } from './IJobManagerService.js';

/**
 * The coordinator prefers live mutations over replay and recovery when
 * resolving event conflicts. The relayer keeps live work first but places
 * expiry-sensitive recovery/refunds ahead of cleanup and reconciliation so
 * backlog replay cannot delay a refund.
 *
 * Lower numbers are more urgent. A waiting job gains one priority level per
 * minute, up to priority 0, so priority 3 reaches the highest class after at
 * most three minutes in the queue.
 */
export const PRIORITY_AGING_INTERVAL_MS = 60_000;

/** Conventional labels for the four configured priority classes. */
export const JOB_PRIORITY_CLASSES: Readonly<Record<JobPriority, string>> = {
  0: 'live_settlement',
  1: 'recovery_refund',
  2: 'cleanup_reconciliation',
  3: 'maintenance_batch',
};

export interface JobPriorityExplanation {
  basePriority: JobPriority;
  effectivePriority: JobPriority;
  baseClass: string;
  effectiveClass: string;
  ageMs: number;
  promotedLevels: number;
  reason: 'configured_priority' | 'aging_promotion';
  tieBreak: 'createdAt_then_id';
}

/**
 * Explain a job's current scheduling class without exposing its payload.
 */
export function explainJobPriority(
  job: Pick<Job, 'id' | 'priority' | 'createdAt'>,
  nowMs = Date.now(),
): JobPriorityExplanation {
  if (!Number.isInteger(job.priority) || job.priority < 0 || job.priority > 3) {
    throw new RangeError(`Job ${job.id} has an invalid priority`);
  }
  if (!Number.isFinite(job.createdAt) || !Number.isFinite(nowMs)) {
    throw new RangeError(`Job ${job.id} has an invalid scheduling timestamp`);
  }

  const ageMs = Math.max(0, nowMs - job.createdAt);
  const promotedLevels = Math.min(
    job.priority,
    Math.floor(ageMs / PRIORITY_AGING_INTERVAL_MS),
  );
  const effectivePriority = (job.priority - promotedLevels) as JobPriority;

  return {
    basePriority: job.priority,
    effectivePriority,
    baseClass: JOB_PRIORITY_CLASSES[job.priority],
    effectiveClass: JOB_PRIORITY_CLASSES[effectivePriority],
    ageMs,
    promotedLevels,
    reason: promotedLevels > 0 ? 'aging_promotion' : 'configured_priority',
    tieBreak: 'createdAt_then_id',
  };
}

/**
 * Compare by effective priority, then oldest creation time, then stable ID.
 * The final string comparison is locale-independent.
 */
export function compareJobsForScheduling(
  a: Pick<Job, 'id' | 'priority' | 'createdAt'>,
  b: Pick<Job, 'id' | 'priority' | 'createdAt'>,
  nowMs = Date.now(),
): number {
  const aPriority = explainJobPriority(a, nowMs).effectivePriority;
  const bPriority = explainJobPriority(b, nowMs).effectivePriority;
  if (aPriority !== bPriority) return aPriority < bPriority ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
