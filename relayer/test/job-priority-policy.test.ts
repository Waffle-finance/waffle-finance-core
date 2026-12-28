import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JobManagerService,
  PriorityQueue,
  PRIORITY_AGING_INTERVAL_MS,
  explainJobPriority,
  type Job,
} from '../src/services/job-manager/index.js';

const makeJob = (id: string, overrides: Partial<Job> = {}): Job => ({
  id,
  type: 'live_settlement',
  priority: 1,
  status: 'pending',
  payload: {},
  createdAt: Date.now(),
  retryCount: 0,
  maxRetries: 0,
  ...overrides,
});

let jobManager: JobManagerService | undefined;

afterEach(() => {
  jobManager?.stop();
  jobManager = undefined;
  vi.useRealTimers();
});

describe('relayer job priority policy', () => {
  it('orders equal-priority jobs by creation time and ID, independent of enqueue order', () => {
    const jobs = [
      makeJob('z', { priority: 1, createdAt: 10 }),
      makeJob('a', { priority: 1, createdAt: 10 }),
      makeJob('older', { priority: 1, createdAt: 5 }),
    ];

    for (const order of [
      jobs,
      [...jobs].reverse(),
      [jobs[1], jobs[2], jobs[0]],
    ]) {
      const queue = new PriorityQueue<Job>();
      for (const queued of order) queue.enqueue(queued, queued.priority);
      expect(queue.getAll(10).map(({ id }) => id)).toEqual(['older', 'a', 'z']);
    }
  });

  it('promotes a waiting priority-3 job to priority 0 within three minutes', () => {
    const queue = new PriorityQueue<Job>();
    const aged = makeJob('aged-batch', { priority: 3, createdAt: 0 });
    const newLive = makeJob('new-live', {
      priority: 0,
      createdAt: 3 * PRIORITY_AGING_INTERVAL_MS,
    });
    queue.enqueue(newLive, newLive.priority);
    queue.enqueue(aged, aged.priority);

    expect(queue.dequeue(3 * PRIORITY_AGING_INTERVAL_MS)?.id).toBe('aged-batch');
    expect(explainJobPriority(aged, 3 * PRIORITY_AGING_INTERVAL_MS)).toMatchObject({
      basePriority: 3,
      effectivePriority: 0,
      promotedLevels: 3,
      reason: 'aging_promotion',
      tieBreak: 'createdAt_then_id',
    });
  });

  it('skips a higher-ranked job when its concurrency limit is full', () => {
    const queue = new PriorityQueue<Job>();
    const blocked = makeJob('blocked-live', { priority: 0, createdAt: 10 });
    const runnable = makeJob('runnable-recovery', { priority: 1, createdAt: 20 });
    queue.enqueue(blocked, blocked.priority);
    queue.enqueue(runnable, runnable.priority);

    expect(queue.dequeueEligible((candidate) => candidate.id === 'runnable-recovery', 20)?.id)
      .toBe('runnable-recovery');
    expect(queue.peek(20)?.id).toBe('blocked-live');
  });

  it('preserves the original age when a failed job is retried', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    jobManager = new JobManagerService({ tickIntervalMs: 10 });

    let attempts = 0;
    let releaseRetry: (() => void) | undefined;
    jobManager.registerExecutor('recovery', () => {
    attempts++;
    if (attempts === 1) return Promise.reject(new Error('transient'));
    return new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    });

    const createdAt = Date.now();
    await jobManager.submitJob(makeJob('retrying-refund', {
    type: 'recovery',
    priority: 1,
    createdAt,
    maxRetries: 1,
    }));
    jobManager.start();
    await vi.advanceTimersByTimeAsync(10);

    expect(attempts).toBe(2);
    expect(jobManager.getJob('retrying-refund')?.createdAt).toBe(createdAt);
    releaseRetry!();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('dispatches a recovery/refund ahead of queued batch work when a slot frees', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    jobManager = new JobManagerService({
      tickIntervalMs: 10,
      limits: { global: 1 },
    });

    const started: string[] = [];
    const releases: Array<() => void> = [];
    const executor = (job: Job) => {
      started.push(job.id);
      return new Promise<void>((resolve) => releases.push(resolve));
    };
    jobManager.registerExecutor('batch', executor);
    jobManager.registerExecutor('recovery', executor);

    await jobManager.submitJob(makeJob('running-batch', {
      type: 'batch',
      priority: 3,
    }));
    await jobManager.submitJob(makeJob('queued-batch', {
      type: 'batch',
      priority: 3,
    }));
    jobManager.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(started).toEqual(['running-batch']);

    await jobManager.submitJob(makeJob('urgent-refund', {
      type: 'recovery',
      priority: 1,
    }));
    releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['running-batch', 'urgent-refund']);

    releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['running-batch', 'urgent-refund', 'queued-batch']);
    releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
  });
});
