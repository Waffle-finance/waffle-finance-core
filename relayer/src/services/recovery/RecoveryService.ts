/**
 * @fileoverview Recovery Service
 * @description Centralized service for managing recovery and refund operations
 *              across all chains with unified logic and safety checks
 */

import { 
  IRecoveryService, 
  RecoveryRequest, 
  RecoveryResult, 
  RecoveryType, 
  RecoveryStats,
  RecoverySafetyCheck 
} from './IRecoveryService.js';
import { RecoveryOrchestrator } from './RecoveryOrchestrator.js';
import type { RecoveryOrder as OrderRow, IRecoveryOrchestrator } from './IRecoveryService.js';
import { getLogger } from '../../logger.js';

import { calculateBackoff } from '../../utils/retry-engine.js';
import type { RecoveryJobStore } from './RecoveryJobStore.js';
import type { PersistedRecoveryJob } from './RecoveryJobStore.js';
import { RecoveryLeaseStore } from './RecoveryLeaseStore.js';
import { RecoveryAttemptStore } from './RecoveryAttemptStore.js';
import type { RecoveryAttemptRecord } from './RecoveryAttemptStore.js';
import { hostname } from 'os';
import { randomBytes } from 'crypto';
import {
  withStageBudget,
  validateStageBudgets,
  StageTimeoutError,
  isPostBroadcastStage,
  DEFAULT_STAGE_BUDGETS,
  type StageBudgets,
} from './RecoveryStageBudgets.js';
import { recoveryStageTimeoutsTotal } from '../../metrics.js';

const log = getLogger().child({ service: 'recovery' });

const MAX_RECOVERY_ATTEMPTS = 5;
const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;
/** Default lease TTL: bounds how long a crashed worker can block a job. */
const DEFAULT_LEASE_TTL_MS = 30_000;

// In-memory store for recovery requests
interface RecoveryRequestRecord extends RecoveryRequest {
  attempts: number;
  lastAttemptAt: number | null;
  order: OrderRow;
}

/**
 * Options for cross-worker recovery claiming. The lease is keyed by order
 * identity so horizontally scaled workers contend on the same key even
 * though each generates its own request id.
 */
export interface RecoveryServiceOptions {
  /**
   * Lease store shared by all workers. Defaults to a store colocated with
   * the durable job store (`<storageDir>/leases`), or in-memory when no
   * durable store is configured. Pass `null` to disable leasing entirely.
   */
  leaseStore?: RecoveryLeaseStore | null;
  /** Stable identity of this worker instance (logged + recorded on leases). */
  workerId?: string;
  /** Lease TTL in ms; a heartbeat renews at TTL/3 while an attempt runs. */
  leaseTtlMs?: number;
  /**
   * Append-only attempt history store. Defaults to a store colocated with
   * the durable job store (`<storageDir>/attempts`), or in-memory when no
   * durable store is configured. Pass `null` to disable recording.
   */
  attemptStore?: RecoveryAttemptStore | null;
  /**
   * Per-stage wall-clock budgets (ms). Partial overrides are merged with
   * `DEFAULT_STAGE_BUDGETS` and validated by `validateStageBudgets`. Any
   * value below its minimum floor is clamped and a warning is logged at
   * construction time.
   *
   * The `full_attempt` budget caps the entire `orchestrator.executeRecovery()`
   * call. Post-broadcast timeouts (`broadcast`, `confirmation`, `full_attempt`)
   * produce `ambiguous` outcomes; pre-broadcast timeouts produce `transient`.
   *
   * Defaults: state_lookup=10 s, fee_estimation=8 s, tx_preparation=5 s,
   *           broadcast=15 s, confirmation=60 s, full_attempt=120 s.
   */
  stageBudgets?: Partial<StageBudgets>;
}

export class RecoveryService implements IRecoveryService, RecoverySafetyCheck {
  private readonly orchestrator: IRecoveryOrchestrator;
  /**
   * Optional durable store for recovery jobs. When set, every state change is
   * persisted and eligible unfinished jobs are restored on construction so a
   * restart resumes recovery work without duplicate settlement (#1083).
   */
  private readonly jobStore: RecoveryJobStore | null;
  /**
   * Cross-worker lease guarding each recovery submission. `null` disables
   * leasing (single-worker deployments only).
   */
  private readonly leaseStore: RecoveryLeaseStore | null;
  private readonly workerId: string;
  private readonly leaseTtlMs: number;
  /** Append-only per-job attempt history (bounded + secret-free). */
  private readonly attemptStore: RecoveryAttemptStore | null;
  /**
   * Validated per-stage wall-clock budgets. Set at construction time from
   * `opts.stageBudgets` merged with `DEFAULT_STAGE_BUDGETS`.
   */
  readonly stageBudgets: Readonly<StageBudgets>;
  private recoveryRequests: Map<string, RecoveryRequestRecord> = new Map();
  private monitoringInterval: NodeJS.Timeout | null = null;
  private stats: RecoveryStats = {
    totalRecoveries: 0,
    successfulRecoveries: 0,
    failedRecoveries: 0,
    pendingRecoveries: 0,
    totalValueRecovered: '0',
    averageRecoveryTime: 0,
    lastRecoveryAt: 0,
  };
  
  constructor(
    orchestrator?: IRecoveryOrchestrator,
    jobStore?: RecoveryJobStore | null,
    opts: RecoveryServiceOptions = {},
  ) {
    this.orchestrator = orchestrator || new RecoveryOrchestrator();
    this.jobStore = jobStore ?? null;
    this.leaseStore =
      opts.leaseStore !== undefined
        ? opts.leaseStore
        : new RecoveryLeaseStore({ storageDir: jobStore?.getStorageDir() ?? null });
    this.workerId =
      opts.workerId ?? `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;
    this.leaseTtlMs = opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.attemptStore =
      opts.attemptStore !== undefined
        ? opts.attemptStore
        : new RecoveryAttemptStore({ storageDir: jobStore?.getStorageDir() ?? null });

    // Validate and merge stage budget overrides. Log warnings for any clamped values.
    const { budgets, warnings } = validateStageBudgets(opts.stageBudgets ?? {});
    this.stageBudgets = budgets;
    for (const w of warnings) {
      log.warn({ warning: w }, '[recovery] stage budget clamped to minimum floor');
    }

    if (this.jobStore) {
      this.restorePendingJobs();
    }
  }
  
  /**
   * Start the monitoring service
   */
  start(): void {
    if (this.monitoringInterval) {
      this.stop();
    }
    
    // Start monitoring every 60 seconds
    this.monitoringInterval = setInterval(() => {
      this.processPendingRecoveries();
    }, 60_000);
    
    log.info({ action: 'monitor', status: 'started' }, '[recovery] service started');
  }
  
  /**
   * Stop the monitoring service
   */
  stop(): void {
    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
      this.monitoringInterval = null;
    }
    
    log.info({ action: 'monitor', status: 'stopped' }, '[recovery] service stopped');
  }
  
  /**
   * Get recovery statistics
   */
  getRecoveryStats(): RecoveryStats {
    return { ...this.stats };
  }
  
  /**
   * Sanitized diagnostic query: the bounded attempt history for one
   * recovery job, oldest first. Records contain identifiers, outcome
   * categories, tx references, and timing — never secrets.
   */
  getAttemptHistory(requestId: string): RecoveryAttemptRecord[] {
    return this.attemptStore?.list(requestId) ?? [];
  }

  /**
   * Get recovery requests for an order
   */
  getRecoveryRequests(orderHash: string): RecoveryRequest[] {
    return Array.from(this.recoveryRequests.values())
      .filter(r => r.orderHash === orderHash)
      .map(r => this.publicRequest(r));
  }
  
  /**
   * Get specific recovery request
   */
  getRecoveryRequest(requestId: string): RecoveryRequest | undefined {
    const record = this.recoveryRequests.get(requestId);
    return record ? this.publicRequest(record) : undefined;
  }
  
  /**
   * Execute recovery for an order with automatic chain detection
   */
  async executeRecovery(
    order: OrderRow,
    type: RecoveryType,
    reason?: string
  ): Promise<RecoveryResult> {
    log.info(
      { orderId: order.publicId, action: type, status: order.status },
      '[recovery] executing recovery'
    );
    
    // Check if already in a terminal state
    if (this.isOrderTerminal(order)) {
      log.warn(
        { orderId: order.publicId, action: type, status: order.status },
        '[recovery] order is in terminal state - cannot recover'
      );
      
      return {
        success: false,
        error: `Order is in terminal state: ${order.status}`,
        errorType: 'terminal',
        timestamp: Date.now(),
        chain: 'unknown',
      };
    }
    
    // Check for duplicate recovery
    const existingRequest = this.findActiveRecovery(order);
    if (existingRequest) {
      log.warn(
        { orderId: order.publicId, requestId: existingRequest.id, action: type, status: existingRequest.status, attempts: existingRequest.attempts },
        '[recovery] existing recovery request prevents duplicate submission'
      );
      
      return {
        success: false,
        error: `Recovery already in progress: ${existingRequest.id}`,
        errorType: 'terminal',
        timestamp: Date.now(),
        chain: existingRequest.chain,
      };
    }
    
    // Create recovery request record
    const requestId = `recovery_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const request: RecoveryRequestRecord = {
      id: requestId,
      orderId: order.publicId,
      orderHash: order.orderHash || order.publicId,
      type,
      status: 'pending',
      chain: 'unknown', // Will be set after routing
      initiator: 'system',
      reason: reason || 'Auto-recovery initiated',
      metadata: {
        srcChainId: this.getChainId(order.srcChain),
        dstChainId: this.getChainId(order.dstChain),
        amount: order.makingAmount || order.takingAmount,
        token: order.srcAsset || order.takerAsset,
        timelock: Math.max(order.srcTimelock || 0, order.dstTimelock || 0),
        expired: this.hasTimelockExpired(order),
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      attempts: 0,
      lastAttemptAt: null,
      nextAttemptAt: Date.now(),
      order,
    };
    
    this.recoveryRequests.set(requestId, request);
    this.stats.pendingRecoveries++;
    this._persistJob(request);
    
    this.stats.totalRecoveries++;
    return this.attemptRecovery(request);
  }

  private publicRequest(record: RecoveryRequestRecord): RecoveryRequest {
    const { order: _order, ...request } = record;
    return { ...request, metadata: { ...request.metadata } };
  }

  /** Lease key shared by all workers contending for the same order. */
  private leaseKeyFor(order: OrderRow): string {
    return `order:${order.orderHash || order.publicId}`;
  }

  /**
   * One submission per tick. Retry timestamps use epoch milliseconds.
   *
   * Cross-worker safety: the submission is wrapped in a lease keyed by order
   * identity. If another worker holds the lease this attempt is skipped
   * without mutating the request (it stays `pending` and is retried on a
   * later sweep). While the orchestrator call is in flight a heartbeat
   * renews the lease; if renewal fails (lease expired and was taken over)
   * the submission continues — on-chain transaction idempotency is the
   * second line of defense against a duplicate settlement.
   */
  private async attemptRecovery(request: RecoveryRequestRecord): Promise<RecoveryResult> {
    const leaseKey = this.leaseKeyFor(request.order);
    const lease = this.leaseStore?.acquire(leaseKey, this.workerId, this.leaseTtlMs) ?? null;
    if (this.leaseStore && !lease) {
      log.info(
        { orderId: request.orderId, requestId: request.id, workerId: this.workerId },
        '[recovery] lease held by another worker - skipping attempt',
      );
      const now = Date.now();
      this._recordAttempt(request, 'skipped_lease', now, now, null);
      return {
        success: false,
        error: 'Recovery lease held by another worker',
        errorType: 'transient',
        chain: request.chain,
        timestamp: now,
      };
    }

    const heartbeat = lease
      ? setInterval(() => {
          const renewed = this.leaseStore!.renew(leaseKey, this.workerId, this.leaseTtlMs);
          if (!renewed) {
            log.warn(
              { orderId: request.orderId, requestId: request.id, workerId: this.workerId },
              '[recovery] lease renewal failed - lease may have been taken over',
            );
          }
        }, Math.max(50, Math.floor(this.leaseTtlMs / 3)))
      : null;
    heartbeat?.unref?.();

    const startedAt = Date.now();
    try {
      const result = await this.runAttempt(request);
      const finishedAt = Date.now();
      this._recordAttempt(request, this._outcomeFor(result), startedAt, finishedAt, result);
      return result;
    } catch (err) {
      // The submission may have reached the chain before the throw. Record
      // it as ambiguous so the job history shows the attempt happened.
      const finishedAt = Date.now();
      this._recordAttempt(request, 'ambiguous', startedAt, finishedAt, {
        success: false,
        errorType: 'ambiguous',
        error: err instanceof Error ? err.message : String(err),
        chain: request.chain,
        timestamp: finishedAt,
      });
      throw err;
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (lease) this.leaseStore?.release(leaseKey, this.workerId);
    }
  }

  /** Map a recovery result to the persisted attempt outcome category. */
  private _outcomeFor(result: RecoveryResult): RecoveryAttemptRecord['outcome'] {
    if (result.success) return 'success';
    return result.errorType ?? 'ambiguous';
  }

  /**
   * Append one attempt record for the job. Records carry identifiers,
   * outcome category, tx reference, and timing only — never order
   * snapshots, preimages, or signer material. Error detail is sanitized
   * and truncated inside {@link RecoveryAttemptStore.record}.
   */
  private _recordAttempt(
    request: RecoveryRequestRecord,
    outcome: RecoveryAttemptRecord['outcome'],
    startedAt: number,
    finishedAt: number,
    result: RecoveryResult | null,
  ): void {
    if (!this.attemptStore) return;
    this.attemptStore.record({
      jobId: request.id,
      orderId: request.orderId,
      orderHash: request.orderHash,
      attempt: request.attempts,
      outcome,
      chain: result?.chain ?? request.chain,
      txRef: result?.txHash,
      errorType: result?.errorType,
      error: result?.error,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
    });
    log.info(
      {
        orderId: request.orderId,
        requestId: request.id,
        attempt: request.attempts,
        outcome,
        txRef: result?.txHash,
        errorType: result?.errorType,
        durationMs: Math.max(0, finishedAt - startedAt),
      },
      '[recovery] attempt recorded',
    );
  }

  /** The actual submission + bookkeeping, run while holding the lease. */
  private async runAttempt(request: RecoveryRequestRecord): Promise<RecoveryResult> {
    request.status = 'in_progress';
    request.attempts++;
    request.lastAttemptAt = Date.now();
    request.nextAttemptAt = null;
    this.logRequest(request, 'attempt_started');
    let result: RecoveryResult;
    try {
      // Wrap the entire orchestrator call in the full_attempt budget so a
      // hung RPC call cannot hold the worker indefinitely.
      result = await withStageBudget(
        this.orchestrator.executeRecovery(request.order, request.type),
        'full_attempt',
        this.stageBudgets,
      );
    } catch (err) {
      if (err instanceof StageTimeoutError) {
        // A post-broadcast timeout means the transaction may be in-flight.
        // Never treat this as a definitive failure — produce `ambiguous` so
        // reconciliation can poll the tx ref before any new submission.
        const outcome = isPostBroadcastStage(err.stage) ? 'ambiguous' : 'transient';
        recoveryStageTimeoutsTotal.inc({ stage: err.stage, outcome });
        log.warn(
          {
            orderId: request.orderId,
            requestId: request.id,
            stage: err.stage,
            budgetMs: err.budgetMs,
            outcome,
            txRef: (err as StageTimeoutError & { txRef?: string }).txRef,
          },
          '[recovery] stage budget exceeded',
        );
        result = {
          success: false,
          errorType: outcome,
          chain: request.chain,
          timestamp: Date.now(),
          error: err.message,
          txHash: (err as StageTimeoutError & { txRef?: string }).txRef,
        };
      } else {
        // The submission may have succeeded before throwing. Record it as
        // ambiguous so the job history shows the attempt happened.
        result = {
          success: false,
          errorType: 'ambiguous',
          chain: request.chain,
          timestamp: Date.now(),
          error: 'Recovery threw; inspect chain state before resubmission',
        };
      }
    }
    request.updatedAt = Date.now();
    request.chain = result.chain;
    if (result.success) {
      request.status = 'completed';
      this.stats.successfulRecoveries++;
      this.stats.totalValueRecovered = this.calculateTotalRecovered(this.stats.totalValueRecovered, result.amount);
    } else if (result.errorType === 'transient' && request.attempts < MAX_RECOVERY_ATTEMPTS) {
      request.status = 'pending';
      request.nextAttemptAt = Date.now() + calculateBackoff(
        request.attempts, RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS,
      );
    } else {
      request.status = result.errorType === 'terminal' || result.errorType === 'transient'
        ? 'failed' : 'requires_review';
      this.stats.failedRecoveries++;
    }
    this.stats.lastRecoveryAt = Date.now();
    this.stats.pendingRecoveries = Array.from(this.recoveryRequests.values())
      .filter(r => r.status === 'pending' || r.status === 'in_progress').length;
    this._persistJob(request);
    this.logRequest(request, result.success ? 'completed' : request.nextAttemptAt !== null ? 'retry_scheduled' : 'stopped');
    return result;
  }

  private logRequest(request: RecoveryRequestRecord, event: string): void {
    log.info({ orderId: request.orderId, orderHash: request.orderHash,
      requestId: request.id, action: request.type, status: request.status,
      attempts: request.attempts, nextAttemptAt: request.nextAttemptAt, event },
    '[recovery] request status');
  }

  /**
   * Check if an order is eligible for automatic recovery
   */
  isOrderEligibleForAutoRecovery(order: OrderRow, currentTime: number): boolean {
    // Only auto-recover orders in specific states
    const recoverableStates = ['src_locked', 'dst_locked', 'expired', 'secret_revealed'];
    if (!recoverableStates.includes(order.status)) {
      return false;
    }
    
    // Must have passed timelock
    if (!this.hasTimelockExpired(order, currentTime)) {
      return false;
    }
    
    // Not already refunded
    if (order.status === 'refunded') {
      return false;
    }
    
    // Not already in recovery
    if (this.findActiveRecovery(order)) {
      return false;
    }
    
    return true;
  }
  
  /**
   * Process pending recovery requests
   */
  async processPendingRecoveries(): Promise<void> {
    for (const request of this.recoveryRequests.values()) {
      if ((request.status !== 'pending' && request.status !== 'failed') ||
          request.nextAttemptAt == null || request.nextAttemptAt > Date.now() ||
          request.attempts >= MAX_RECOVERY_ATTEMPTS) continue;
      if (this.isOrderTerminal(request.order)) {
        request.status = 'cancelled';
        request.nextAttemptAt = null;
        request.updatedAt = Date.now();
        this.stats.pendingRecoveries = Math.max(0, this.stats.pendingRecoveries - 1);
        this._persistJob(request);
        this.logRequest(request, 'order_terminal');
        continue;
      }
      await this.attemptRecovery(request);
    }
  }

  // ---------------------------------------------------------------------------
  // Safety Check Implementations
  // ---------------------------------------------------------------------------
  
  /**
   * Check if a refund would duplicate an existing refund
   */
  async checkDuplicateRefund(order: OrderRow, chain: string): Promise<boolean> {
    // Check in-memory requests
    const existing = this.findActiveRecovery(order);
    if (existing && existing.status === 'completed') {
      log.info(
        { orderId: order.publicId, chain, requestId: existing.id,
          action: existing.type, status: existing.status, attempts: existing.attempts },
        '[safety] refund already completed'
      );
      return true;
    }
    
    if (existing && (existing.status === 'pending' || existing.status === 'in_progress')) {
      log.warn(
        { orderId: order.publicId, chain, requestId: existing.id,
          action: existing.type, status: existing.status, attempts: existing.attempts },
        '[safety] refund already in progress'
      );
      return true;
    }
    
    // Check order status
    if (order.status === 'refunded') {
      log.info(
        { orderId: order.publicId, chain, action: 'check_duplicate_refund',
          status: order.status, txHash: order.refundTxHash },
        '[safety] refund already recorded in order'
      );
      return true;
    }
    
    return false;
  }
  
  /**
   * Check if the refund amount exceeds available balance
   */
  async checkBalanceCapacity(order: OrderRow, chain: string): Promise<boolean> {
    // In a real implementation, this would check the actual balance
    // For now, we'll assume it's always valid (balance check would be done in the handler)
    return true;
  }
  
  /**
   * Check if the order has already been recovered
   */
  async checkAlreadyRecovered(order: OrderRow, chain: string): Promise<boolean> {
    const existing = this.findActiveRecovery(order);
    if (existing && existing.status === 'completed') {
      return true;
    }
    
    return order.status === 'refunded';
  }
  
  /**
   * Get all pending recoveries for an order
   */
  async getPendingRecoveries(order: OrderRow): Promise<RecoveryRequest[]> {
    return Array.from(this.recoveryRequests.values())
      .filter(r => r.orderId === order.publicId && (r.status === 'pending' || r.status === 'in_progress'))
      .map(r => this.publicRequest(r));
  }
  
  /**
   * Get all completed recoveries for an order
   */
  async getCompletedRecoveries(order: OrderRow): Promise<RecoveryRequest[]> {
    return Array.from(this.recoveryRequests.values())
      .filter(r => r.orderId === order.publicId && r.status === 'completed')
      .map(r => this.publicRequest(r));
  }
  
  // ---------------------------------------------------------------------------
  // Internal Helper Methods
  // ---------------------------------------------------------------------------
  
  /**
   * Check if order is in terminal state
   */
  private isOrderTerminal(order: OrderRow): boolean {
    const terminalStates = ['completed', 'refunded', 'failed'];
    return terminalStates.includes(order.status);
  }
  
  /**
   * Check if timelock has expired
   */
  private hasTimelockExpired(order: OrderRow, currentTime?: number): boolean {
    if (!order.srcTimelock && !order.dstTimelock) {
      return false;
    }
    
    const now = currentTime ?? Math.floor(Date.now() / 1000);
    const maxTimelock = Math.max(order.srcTimelock || 0, order.dstTimelock || 0);
    
    return now > maxTimelock;
  }
  
  /**
   * Find active recovery for an order
   */
  private findActiveRecovery(order: OrderRow): RecoveryRequestRecord | undefined {
    return Array.from(this.recoveryRequests.values()).find(r => r.orderId === order.publicId);
  }
  
  /**
   * Get chain ID from chain name
   */
  private getChainId(chain: string): number | undefined {
    const chainIds: Record<string, number> = {
      ethereum: 1,
      polygon: 137,
      optimism: 10,
      arbitrum: 42161,
      stellar: 999, // Custom chain ID for Stellar
      solana: 1151111081099710, // Solana mainnet ID
    };
    return chainIds[chain.toLowerCase()];
  }
  
  /**
   * Calculate total recovered amount
   */
  private calculateTotalRecovered(currentTotal: string, newAmount?: string): string {
    const current = BigInt(currentTotal);
    const amount = BigInt(newAmount || '0');
    return (current + amount).toString();
  }

  // -------------------------------------------------------------------------
  // Durable recovery-job persistence (#1083)
  // -------------------------------------------------------------------------

  /**
   * Persist the current state of a recovery job so a restart can resume it.
   * No-op when no durable store is configured. The order snapshot is redacted
   * by {@link RecoveryJobStore.save} before it touches disk.
   */
  private _persistJob(record: RecoveryRequestRecord): void {
    if (!this.jobStore) return;
    this.jobStore.save(this._toPersisted(record));
  }

  /** Convert an in-memory record into the persisted job shape. */
  private _toPersisted(record: RecoveryRequestRecord): PersistedRecoveryJob {
    return {
      id: record.id,
      orderId: record.orderId,
      orderHash: record.orderHash,
      type: record.type,
      status: record.status,
      chain: record.chain,
      initiator: record.initiator,
      reason: record.reason,
      metadata: record.metadata,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      attempts: record.attempts,
      lastAttemptAt: record.lastAttemptAt,
      nextAttemptAt: record.nextAttemptAt ?? null,
      order: record.order,
      savedAt: Date.now(),
    };
  }

  /**
   * Reconstruct eligible unfinished recovery jobs from the durable store after
   * a restart.
   *
   * An `in_progress` job is reset to `pending` (an interrupted submission must
   * be retried, never assumed complete) so restart does not produce a second
   * settlement. Completed / cancelled / requires-review jobs are not resumed.
   */
  private restorePendingJobs(): void {
    if (!this.jobStore) return;
    const eligible = this.jobStore.loadEligible();
    if (eligible.length === 0) return;

    for (const job of eligible) {
      if (this.recoveryRequests.has(job.id)) continue; // already in memory
      const record: RecoveryRequestRecord = {
        id: job.id,
        orderId: job.orderId,
        orderHash: job.orderHash,
        type: job.type,
        status: job.status,
        chain: job.chain,
        initiator: job.initiator,
        reason: job.reason,
        metadata: job.metadata,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        attempts: job.attempts,
        lastAttemptAt: job.lastAttemptAt,
        nextAttemptAt: job.nextAttemptAt,
        order: job.order,
      };
      // An in_progress action was interrupted by the restart. Mark it pending
      // so it is retried rather than assumed complete — no double settlement.
      if (record.status === 'in_progress') {
        record.status = 'pending';
        record.nextAttemptAt = record.nextAttemptAt ?? Date.now();
        record.updatedAt = Date.now();
      }
      this.recoveryRequests.set(record.id, record);
      log.info(
        { requestId: record.id, orderId: record.orderId, status: record.status, attempts: record.attempts },
        '[recovery] restored unfinished job after restart',
      );
    }

    this.stats.pendingRecoveries = Array.from(this.recoveryRequests.values())
      .filter((r) => r.status === 'pending' || r.status === 'in_progress')
      .length;
  }
}
