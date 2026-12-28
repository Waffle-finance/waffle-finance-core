/**
 * @fileoverview Job Manager Service
 * @description Centralized priority queue with concurrency control for relayer jobs.
 *
 * Priority levels (lower number = higher priority):
 *   0 — live_settlement: orders actively in their settlement window
 *   1 — recovery: orders past timelock that need a refund
 *   2 — cleanup: orphaned / stale order archival
 *   3 — maintenance: health checks, batch reconciliation
 *
 * A queued job gains one effective priority level per minute, capped at 0.
 * Within an effective priority, older `createdAt` sorts first, then job ID.
 * Thus priority 3 reaches the live-settlement class within three minutes;
 * the bound assumes the job remains eligible and execution slots keep freeing.
 *
 * Concurrency model
 * -----------------
 * Three nested guards prevent RPC overload:
 *   1. Global cap  — total slots across all job types combined
 *   2. Per-type cap — independent quota per JobType
 *   3. Per-priority cap — high-priority work can always make progress even
 *      when lower-priority jobs are saturating the global pool
 *
 * The scheduler loop runs every `tickIntervalMs` (default 50 ms). Each tick
 * dispatches the highest-ranked job whose type and priority limits allow it.
 * It skips jobs blocked by those limits rather than leaving available capacity
 * idle, and stops when the global cap is reached or no queued job can run.
 *
 * Job lifecycle
 * -------------
 *   pending → running → completed | failed
 *   Any state → cancelled  (if cancelJob() is called before execution)
 *
 * Backpressure
 * ------------
 * The pending queue is bounded by `maxQueueDepth`.  When it is full,
 * `submitJob()` rejects with `QueueFullError` instead of growing the queue
 * without limit; producers either shed the work or wait on
 * `whenCapacityAvailable()` before resubmitting.  Retries of jobs that were
 * already admitted are always re-enqueued, so the queue can exceed the cap by
 * at most the global concurrency limit (one retry per running job).
 *
 * Terminal job records (completed / failed / cancelled) are kept for
 * introspection up to `maxRetainedJobs`, oldest pruned first, so the registry
 * does not grow for the life of the process.
 *
 * A freed concurrency slot triggers an immediate dispatch instead of waiting
 * for the next tick, which removes up to `tickIntervalMs` of idle latency per
 * job under load (see test/load/order-load.test.ts).
 *
 * Retry
 * -----
 * Jobs with retryCount < maxRetries are re-enqueued at their original priority
 * after a failed execution. The retry count is incremented before re-enqueue;
 * their original createdAt is retained so retrying cannot reset aging.
 * Retryable failures use bounded, jittered exponential backoff per explicit
 * chain/provider scope; jobs without one are isolated by job ID. A cooling
 * scope is skipped during dequeue so eligible work on other scopes can run.
 *
 * Metrics
 * -------
 * All queue metrics are updated synchronously on every state transition so
 * the /health endpoint always reflects the live queue state.
 */

import type {
  Job,
  JobPriority,
  JobStatus,
  JobType,
  IJobManagerService,
  JobResult,
  ConcurrencyLimits,
  JobManagerStats,
} from './IJobManagerService.js';
import { DEFAULT_CONCURRENCY_LIMITS } from './IJobManagerService.js';
import { PriorityQueue } from './PriorityQueue.js';
import { ConcurrencyLimiter } from './ConcurrencyLimiter.js';
import {
  jobQueueDepthGauge,
  jobRunningGauge,
  jobSubmittedTotal,
  jobCompletedTotal,
  jobFailedTotal,
  jobCancelledTotal,
  jobRejectedTotal,
  jobWaitDurationSeconds,
  jobProcessingDurationSeconds,
  jobQueueCapacityUtilization,
} from './metrics.js';
import { getLogger } from '../../logger.js';
import { explainJobPriority, type JobPriorityExplanation } from './priority-policy.js';
import {
  calculateJobRetryDelay,
  classifyJobFailure,
  JOB_RETRY_STATE_RESET_MS,
  MAX_JOB_RETRY_SCOPES,
  resolveJobRetryScope,
  type ResolvedJobRetryScope,
} from './retry-backoff.js';

const log = getLogger().child({ service: 'job-manager' });

interface RetryBackoffState {
  failureCount: number;
  failureClass: NonNullable<Job['failureClass']>;
  nextRetryAt: number;
  lastFailureAt: number;
}

function safeErrorType(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : 'Error';
}

function safeRetryScope(scope: ResolvedJobRetryScope): {
  kind: ResolvedJobRetryScope['kind'];
  chain: string;
  providerFingerprint?: string;
} {
  return {
    kind: scope.kind,
    chain: scope.chain,
    providerFingerprint: scope.providerFingerprint,
  };
}

// ---------------------------------------------------------------------------
// Executor registry
// ---------------------------------------------------------------------------

/**
 * Executor functions registered per JobType by the application at startup.
 * The job manager calls the matching executor when dequeuing a job.
 */
export type JobExecutor = (job: Job) => Promise<unknown>;

/** Default cap on pending (not yet running) jobs. */
export const DEFAULT_MAX_QUEUE_DEPTH = 1_000;
/** Default number of terminal job records retained for introspection. */
export const DEFAULT_MAX_RETAINED_JOBS = 10_000;

export interface JobManagerOptions {
  limits?: Partial<ConcurrencyLimits>;
  tickIntervalMs?: number;
  /** Maximum pending jobs before submitJob() rejects with QueueFullError. */
  maxQueueDepth?: number;
  /** Maximum terminal job records kept in the registry. */
  maxRetainedJobs?: number;
}

/**
 * Thrown by submitJob()/submitJobs() when admitting the job(s) would push the
 * pending queue past `maxQueueDepth`.  Nothing is enqueued when this is thrown.
 */
export class QueueFullError extends Error {
  readonly code = 'JOB_QUEUE_FULL';
  constructor(
    public readonly queueDepth: number,
    public readonly maxQueueDepth: number,
    public readonly requested = 1,
  ) {
    super(
      `job queue full: ${queueDepth}/${maxQueueDepth} pending, cannot admit ${requested} more`,
    );
    this.name = 'QueueFullError';
  }
}

// ---------------------------------------------------------------------------
// Job Manager Service
// ---------------------------------------------------------------------------

export class JobManagerService implements IJobManagerService {
  private readonly queue = new PriorityQueue<Job>();
  private readonly limiter: ConcurrencyLimiter;
  private readonly registry = new Map<string, Job>(); // id → Job (all states)
  private readonly executors = new Map<JobType, JobExecutor>();
  private readonly retryBackoffs = new Map<string, RetryBackoffState>();
  private readonly retryScopes = new WeakMap<Job, ResolvedJobRetryScope>();

  private tickHandle: NodeJS.Timeout | null = null;
  private readonly tickIntervalMs: number;
  private readonly maxQueueDepth: number;
  private readonly maxRetainedJobs: number;
  /** Ids of terminal jobs in completion order, for retention pruning. */
  private readonly terminalOrder: string[] = [];
  /** Producers waiting for the queue to drop below maxQueueDepth. */
  private capacityWaiters: Array<() => void> = [];
  private paused = false;
  private running = false;

  // Rolling timing samples (last 1000 jobs)
  private readonly waitSamples: number[] = [];
  private readonly processSamples: number[] = [];
  private readonly SAMPLE_WINDOW = 1000;

  // Counters (mirrored in Prometheus, kept here for cheap stats() calls)
  private totalSubmitted = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private totalCancelled = 0;
  private totalRejected = 0;

  constructor(options: JobManagerOptions = {}) {
    this.limiter = new ConcurrencyLimiter({
      ...DEFAULT_CONCURRENCY_LIMITS,
      ...options.limits,
    });
    this.tickIntervalMs = options.tickIntervalMs ?? 50;
    this.maxQueueDepth = Math.max(1, options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH);
    this.maxRetainedJobs = Math.max(0, options.maxRetainedJobs ?? DEFAULT_MAX_RETAINED_JOBS);
  }

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.tickHandle = setInterval(() => this.tick(), this.tickIntervalMs);
    log.info({ tickIntervalMs: this.tickIntervalMs }, '[job-manager] started');
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    log.info('[job-manager] stopped');
  }

  pause(): void {
    this.paused = true;
    log.info('[job-manager] paused');
  }

  resume(): void {
    this.paused = false;
    log.info('[job-manager] resumed');
  }

  // --------------------------------------------------------------------------
  // Executor registration
  // --------------------------------------------------------------------------

  /**
   * Register an executor for a job type. Must be called before start().
   * Replaces any previously registered executor for the same type.
   */
  registerExecutor(type: JobType, executor: JobExecutor): void {
    this.executors.set(type, executor);
    log.info({ type }, '[job-manager] executor registered');
  }

  // --------------------------------------------------------------------------
  // Job submission
  // --------------------------------------------------------------------------

  async submitJob(job: Job): Promise<string> {
    this.assertCapacity(job.type, 1);
    return this.admit(job);
  }

  /**
   * Resolve once the pending queue is below `maxQueueDepth`.  Producers use
   * this to wait instead of retrying in a tight loop after QueueFullError.
   */
  whenCapacityAvailable(): Promise<void> {
    if (this.queue.size() < this.maxQueueDepth) return Promise.resolve();
    return new Promise<void>((resolve) => this.capacityWaiters.push(resolve));
  }

  /** Configured pending-queue cap. */
  getMaxQueueDepth(): number {
    return this.maxQueueDepth;
  }

  private assertCapacity(type: JobType, requested: number): void {
    const depth = this.queue.size();
    if (depth + requested > this.maxQueueDepth) {
      this.totalRejected += requested;
      jobRejectedTotal.inc({ type }, requested);
      log.warn(
        { type, queueDepth: depth, maxQueueDepth: this.maxQueueDepth, requested },
        '[job-manager] queue full — rejecting submission',
      );
      throw new QueueFullError(depth, this.maxQueueDepth, requested);
    }
  }

  private admit(job: Job): string {
    const queuedAt = Date.now();
    const enriched: Job = {
      ...job,
      status: 'pending' as JobStatus,
      createdAt: job.createdAt ?? queuedAt,
      queuedAt,
      retryCount: job.retryCount ?? 0,
      maxRetries: job.maxRetries ?? 0,
    };

    const retryScope = resolveJobRetryScope(enriched);
    const backoff = this.retryBackoffs.get(retryScope.key);
    if (backoff && queuedAt < backoff.nextRetryAt) {
      enriched.nextRetryAt = backoff.nextRetryAt;
      enriched.retryScopeFailureClass = backoff.failureClass;
    }

    this.registry.set(enriched.id, enriched);
    this.retryScopes.set(enriched, retryScope);
    this.queue.enqueue(enriched, enriched.priority);

    this.totalSubmitted++;
    jobSubmittedTotal.inc({ type: enriched.type, priority: String(enriched.priority) });
    this.refreshGauges();

    log.debug(
      {
        jobId: enriched.id,
        type: enriched.type,
        priority: enriched.priority,
        priorityExplanation: explainJobPriority(enriched, queuedAt),
        retryScope: safeRetryScope(retryScope),
        failureClass: enriched.retryScopeFailureClass,
        nextRetryAt: enriched.nextRetryAt ?? null,
      },
      '[job-manager] job submitted'
    );

    return enriched.id;
  }

  /**
   * Submit a batch atomically with respect to backpressure: either every job
   * fits under `maxQueueDepth` and all are enqueued, or none are.
   */
  async submitJobs(jobs: Job[], batchId?: string): Promise<string[]> {
    if (jobs.length === 0) return [];
    this.assertCapacity(jobs[0].type, jobs.length);
    return jobs.map((job) => this.admit(batchId ? { ...job, batchId } : job));
  }

  // --------------------------------------------------------------------------
  // Cancellation
  // --------------------------------------------------------------------------

  cancelJob(id: string): boolean {
    const job = this.registry.get(id);
    if (!job) return false;
    if (job.status === 'running') {
      // Cannot cancel in-flight; the executor owns the slot.
      log.warn({ jobId: id }, '[job-manager] cannot cancel running job');
      return false;
    }
    if (job.status !== 'pending') return false;

    const removed = this.queue.remove(id);
    if (removed) {
      job.status = 'cancelled';
      job.completedAt = Date.now();
      this.totalCancelled++;
      jobCancelledTotal.inc({ type: job.type });
      this.retainTerminal(job);
      this.notifyCapacity();
      this.refreshGauges();
      log.info({ jobId: id }, '[job-manager] job cancelled');
    }
    return removed;
  }

  // --------------------------------------------------------------------------
  // Introspection
  // --------------------------------------------------------------------------

  getJob(id: string): Job | undefined {
    const job = this.registry.get(id);
    return job ? { ...job } : undefined;
  }

  getJobs(filters: {
    type?: JobType;
    status?: JobStatus;
    priority?: JobPriority;
    limit?: number;
    offset?: number;
  } = {}): Job[] {
    let results = Array.from(this.registry.values());

    if (filters.type !== undefined)     results = results.filter(j => j.type === filters.type);
    if (filters.status !== undefined)   results = results.filter(j => j.status === filters.status);
    if (filters.priority !== undefined) results = results.filter(j => j.priority === filters.priority);

    const offset = filters.offset ?? 0;
    const limit  = filters.limit  ?? results.length;
    return results.slice(offset, offset + limit).map(j => ({ ...j }));
  }

  getPendingCount(): Record<JobPriority, number> {
    return this.queue.getCounts();
  }

  getRunningCount(): Record<JobType, number> {
    const counts: Record<JobType, number> = {
      live_settlement: 0,
      recovery: 0,
      cleanup: 0,
      maintenance: 0,
      batch: 0,
      reconciliation: 0,
    };
    for (const job of this.registry.values()) {
      if (job.status === 'running') counts[job.type]++;
    }
    return counts;
  }

  getTotalCount(): number {
    return this.registry.size;
  }

  getLimits(): ConcurrencyLimits {
    return this.limiter.getLimits();
  }

  updateLimits(limits: Partial<ConcurrencyLimits>): void {
    this.limiter.updateLimits(limits);
  }

  /** Total submissions rejected by backpressure since construction. */
  getRejectedCount(): number {
    return this.totalRejected;
  }

  getStats(): JobManagerStats {
    const byPriority: Record<JobPriority, number> = { 0: 0, 1: 0, 2: 0, 3: 0 };
    const byType: Record<JobType, number> = {
      live_settlement: 0, recovery: 0, cleanup: 0,
      maintenance: 0, batch: 0, reconciliation: 0,
    };
    const byStatus: Record<JobStatus, number> = {
      pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0,
    };

    for (const job of this.registry.values()) {
      byPriority[job.priority]++;
      byType[job.type]++;
      byStatus[job.status]++;
    }

    const avgWait = this.average(this.waitSamples);
    const avgProcess = this.average(this.processSamples);
    const pendingCounts = this.queue.getCounts();
    const pendingJobs = Object.values(pendingCounts).reduce((a, b) => a + b, 0);

    return {
      totalSubmitted: this.totalSubmitted,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalCancelled: this.totalCancelled,
      avgWaitTime: avgWait,
      avgProcessingTime: avgProcess,
      queueDepth: this.queue.size(),
      runningJobs: byStatus.running,
      pendingJobs,
      byPriority,
      byType,
      byStatus,
    };
  }

  clear(): void {
    this.queue.clear();
    this.retryBackoffs.clear();
    // Keep completed/failed records for audit but remove pending ones from registry
    for (const [id, job] of this.registry.entries()) {
      if (job.status === 'pending') {
        job.status = 'cancelled';
        job.nextRetryAt = undefined;
        job.retryScopeFailureClass = undefined;
        job.completedAt = Date.now();
        this.totalCancelled++;
        this.retainTerminal(job);
      }
    }
    this.notifyCapacity();
    this.refreshGauges();
    log.warn('[job-manager] queue cleared');
  }

  // --------------------------------------------------------------------------
  // Scheduler tick
  // --------------------------------------------------------------------------

  private tick(): void {
    this.pruneRetryBackoffs(Date.now());
    if (this.paused || this.queue.isEmpty()) return;

    // Drain as many jobs as concurrency allows in one tick.
    let dispatched = 0;

    while (!this.queue.isEmpty()) {
      const selectedAt = Date.now();
      const job = this.queue.dequeueEligible(
        (candidate) =>
          this.limiter.canExecute(candidate.type, candidate.priority) &&
          this.isRetryReady(candidate, selectedAt),
        selectedAt,
      );
      if (!job) break;

      // Reserve slot and execute asynchronously
      if (!this.limiter.reserve(job.type, job.priority)) {
        this.queue.enqueue(job, job.priority);
        break;
      }
      job.nextRetryAt = undefined;
      job.retryScopeFailureClass = undefined;
      this.execute(job, explainJobPriority(job, selectedAt));
      dispatched++;
    }

    if (dispatched > 0) {
      this.notifyCapacity();
      this.refreshGauges();
    }
  }

  // --------------------------------------------------------------------------
  // Execution
  // --------------------------------------------------------------------------

  private async execute(
    job: Job,
    priorityExplanation: JobPriorityExplanation,
  ): Promise<void> {
    const waitMs = Math.max(0, Date.now() - (job.queuedAt ?? job.createdAt));
    this.recordSample(this.waitSamples, waitMs);
    jobWaitDurationSeconds.observe(
      { type: job.type, priority: String(job.priority) },
      waitMs / 1000
    );

    job.status = 'running';
    job.startedAt = Date.now();
    this.refreshGauges();

    log.debug(
      {
        jobId: job.id,
        type: job.type,
        priority: job.priority,
        priorityExplanation,
        waitMs,
      },
      '[job-manager] executing job'
    );

    const executor = this.executors.get(job.type);

    try {
      if (!executor) {
        throw new Error(`No executor registered for job type: ${job.type}`);
      }
      job.result = await executor(job);
      this.clearRetryBackoff(job);
      this.completeJob(job);
    } catch (err: unknown) {
      this.failJob(job, err);
    } finally {
      this.limiter.release(job.type, job.priority);
      this.refreshGauges();
      // Hand the freed slot to the next queued job right away rather than
      // leaving it idle until the next scheduler tick.
      if (this.running) this.tick();
    }
  }

  private completeJob(job: Job): void {
    const processMs = Date.now() - (job.startedAt ?? Date.now());
    this.recordSample(this.processSamples, processMs);
    jobProcessingDurationSeconds.observe(
      { type: job.type, priority: String(job.priority) },
      processMs / 1000
    );

    job.status = 'completed';
    job.completedAt = Date.now();
    this.totalCompleted++;
    jobCompletedTotal.inc({ type: job.type });
    this.retainTerminal(job);

    log.debug(
      { jobId: job.id, type: job.type, processMs },
      '[job-manager] job completed'
    );
  }

  private failJob(job: Job, error: unknown): void {
    const processMs = Date.now() - (job.startedAt ?? Date.now());
    const now = Date.now();
    const errorMessage = error instanceof Error ? error.message : String(error);
    const failureClass = classifyJobFailure(error, job.retryScope?.chain);
    const scope = this.getRetryScope(job);
    let backoffState: RetryBackoffState | undefined;
    let backoffMs: number | undefined;

    job.error = errorMessage;
    job.failureClass = failureClass;

    if (failureClass !== 'terminal') {
      backoffMs = this.recordRetryBackoff(scope, failureClass, now);
      backoffState = this.retryBackoffs.get(scope.key);
    }

    // Retry if allowed
    if (failureClass !== 'terminal' && job.retryCount < job.maxRetries && backoffState) {
      job.retryCount++;
      job.status = 'pending';
      job.startedAt = undefined;
      job.queuedAt = now;
      job.nextRetryAt = backoffState.nextRetryAt;
      job.retryScopeFailureClass = failureClass;
      this.queue.enqueue(job, job.priority);

      log.warn(
        {
          jobId: job.id,
          type: job.type,
          retryCount: job.retryCount,
          maxRetries: job.maxRetries,
          errorType: safeErrorType(error),
          failureClass,
          retryScope: safeRetryScope(scope),
          backoffMs,
          nextRetryAt: job.nextRetryAt,
          priorityExplanation: explainJobPriority(job),
        },
        '[job-manager] job failed, retrying'
      );
      return;
    }

    // No retries left
    this.recordSample(this.processSamples, processMs);
    job.status = 'failed';
    job.nextRetryAt = undefined;
    job.retryScopeFailureClass = undefined;
    job.completedAt = Date.now();
    this.totalFailed++;
    jobFailedTotal.inc({ type: job.type });
    this.retainTerminal(job);

    log.error(
      {
        jobId: job.id,
        type: job.type,
        errorType: safeErrorType(error),
        failureClass,
        retryable: false,
        retryScope: safeRetryScope(scope),
        scopeNextRetryAt: backoffState?.nextRetryAt ?? null,
      },
      '[job-manager] job failed permanently'
    );
  }

  private isRetryReady(job: Job, now: number): boolean {
    const state = this.retryBackoffs.get(this.getRetryScope(job).key);
    return !state || now >= state.nextRetryAt;
  }

  private clearRetryBackoff(job: Job): void {
    const scopeKey = this.getRetryScope(job).key;
    if (!this.retryBackoffs.delete(scopeKey)) return;
    for (const queuedJob of this.registry.values()) {
      if (queuedJob.status === 'pending' && this.getRetryScope(queuedJob).key === scopeKey) {
        queuedJob.nextRetryAt = undefined;
        queuedJob.retryScopeFailureClass = undefined;
      }
    }
  }

  private getRetryScope(job: Job): ResolvedJobRetryScope {
    let scope = this.retryScopes.get(job);
    if (!scope) {
      scope = resolveJobRetryScope(job);
      this.retryScopes.set(job, scope);
    }
    return scope;
  }

  private recordRetryBackoff(
    scope: ResolvedJobRetryScope,
    failureClass: NonNullable<Job['failureClass']>,
    now: number,
  ): number {
    this.pruneRetryBackoffs(now);
    if (!this.retryBackoffs.has(scope.key) && this.retryBackoffs.size >= MAX_JOB_RETRY_SCOPES) {
      let oldestKey: string | undefined;
      let oldestFailureAt = Number.POSITIVE_INFINITY;
      for (const [key, state] of this.retryBackoffs) {
        if (
          state.lastFailureAt < oldestFailureAt ||
          (state.lastFailureAt === oldestFailureAt &&
            (oldestKey === undefined || key < oldestKey))
        ) {
          oldestKey = key;
          oldestFailureAt = state.lastFailureAt;
        }
      }
      if (oldestKey !== undefined) this.retryBackoffs.delete(oldestKey);
    }

    const previous = this.retryBackoffs.get(scope.key);
    const failureCount =
      previous && now - previous.lastFailureAt <= JOB_RETRY_STATE_RESET_MS
        ? previous.failureCount + 1
        : 1;
    const delay = calculateJobRetryDelay(failureCount, failureClass);
    const state: RetryBackoffState = {
      failureCount,
      failureClass,
      nextRetryAt: now + delay,
      lastFailureAt: now,
    };
    this.retryBackoffs.set(scope.key, state);

    for (const job of this.registry.values()) {
      if (job.status === 'pending' && this.getRetryScope(job).key === scope.key) {
        job.nextRetryAt = state.nextRetryAt;
        job.retryScopeFailureClass = state.failureClass;
      }
    }
    return delay;
  }

  private pruneRetryBackoffs(now: number): void {
    for (const [key, state] of this.retryBackoffs) {
      if (now - state.lastFailureAt > JOB_RETRY_STATE_RESET_MS) {
        this.retryBackoffs.delete(key);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Gauge refresh
  // --------------------------------------------------------------------------

  private refreshGauges(): void {
    const usage = this.limiter.getUsage();
    const limits = this.limiter.getLimits();

    jobQueueDepthGauge.set(this.queue.size());
    jobRunningGauge.set(usage.global);

    // Utilization per type
    for (const [type, active] of Object.entries(usage.byType)) {
      const cap = limits.byType[type as JobType] ?? 1;
      jobQueueCapacityUtilization.set(
        { type },
        cap > 0 ? active / cap : 0
      );
    }
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  /**
   * Wake producers blocked in whenCapacityAvailable(), FIFO, one per free
   * queue slot.  Waking everyone would cause a thundering herd where most
   * producers immediately hit QueueFullError again.
   */
  private notifyCapacity(): void {
    const free = this.maxQueueDepth - this.queue.size();
    if (free <= 0 || this.capacityWaiters.length === 0) return;
    const wake = this.capacityWaiters.splice(0, free);
    for (const resolve of wake) resolve();
  }

  /** Track a terminal job and prune the oldest beyond maxRetainedJobs. */
  private retainTerminal(job: Job): void {
    this.terminalOrder.push(job.id);
    while (this.terminalOrder.length > this.maxRetainedJobs) {
      const oldest = this.terminalOrder.shift()!;
      const record = this.registry.get(oldest);
      // A re-submitted id may be live again; only prune terminal records.
      if (record && record.status !== 'pending' && record.status !== 'running') {
        this.registry.delete(oldest);
      }
    }
  }

  private recordSample(arr: number[], value: number): void {
    arr.push(value);
    if (arr.length > this.SAMPLE_WINDOW) arr.shift();
  }

  private average(arr: number[]): number {
    if (arr.length === 0) return 0;
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  }
}

// ---------------------------------------------------------------------------
// Process-wide singleton
// ---------------------------------------------------------------------------

export const globalJobManager = new JobManagerService();
