import type { Logger } from "pino";
import {
  OrdersRepository,
  type OrderRow,
  type OrderHistoryResult,
  type AnnounceOrderInput,
  type Chain,
  type OrderStatus,
  type SorobanCheckpoint,
  type SorobanRecoveryMarker
} from "../persistence/orders-repo.js";
import { canTransition, isTerminal } from "../state-machine/order-machine.js";
import { utcNowSeconds } from "../persistence/utc-now.js";
import {
  canTransition,
  isTerminal,
  isKnownTransition,
} from "../state-machine/order-machine.js";
import {
  ordersTotal,
  orderLifecycleTransitions,
  orderStateDuration,
  orderCurrentState,
  resolverLockActionsTotal,
  ordersExpiredSkippedTotal,
  ordersExpiredTerminalSkippedTotal,
  reconciliationEventsSkipped,
  recordPhaseDwell,
  recordSwapCompletion,
  refreshPhaseRatios,
  expiredOrdersBacklog,
  observeEventToApiFreshness,
} from "../metrics.js";
import { announceSchema, type AnnounceInput } from "../validation/announce.js";
import { HistoryCache } from "./history-cache.js";
import type { AuditRepository } from "../audit/audit-repo.js";
import { buildOrderAuditEntry } from "../audit/audit-log.js";
import { getRequestId, setOrderId } from "../request-context.js";
import type { SseBroker } from "../sse/sse-broker.js";
import {
  buildOrderCreatedPayload,
  buildOrderClaimedPayload,
  buildOrderRefundedPayload,
  buildSecretRevealedPayload,
  buildStatusChangedPayload,
} from "../sse/event-builders.js";

// Re-exported so existing importers (routes, services barrel) keep working
// while the schema itself now lives in the shared validation module.
export { announceSchema };
export type { AnnounceInput };

/**
 * Identifies the service or operation that triggered an order mutation.
 *
 * Used in `audit_log` and `order_events` rows so incident responders can
 * reconstruct exactly which component caused each state change (#746).
 *
 *   ethereum_listener  — live EthereumListener event
 *   soroban_listener   — live SorobanListener event
 *   solana_listener    — live SolanaListener event
 *   reconciler         — reconciler catch-up replay run
 *   secret_reconciler  — SecretReconciler preimage recovery
 *   expiry_scan        — scheduled expiry scan
 *   operator_http      — authenticated operator HTTP call
 *   system             — coordinator-internal (startup, fallback, etc.)
 */
export type MutationActor =
  | "ethereum_listener"
  | "soroban_listener"
  | "solana_listener"
  | "reconciler"
  | "secret_reconciler"
  | "expiry_scan"
  | "operator_http"
  | "system";

export class OrderValidationError extends Error {}

/* ── Observability helpers ───────────────────────────────────────────────── */

/**
 * Module-level snapshot of active-order counts per (direction, phase).
 *
 * Maintained synchronously alongside the `coordinator_order_current_state`
 * gauge so `refreshPhaseRatios` can compute normalised ratios on the hot
 * path without hitting the DB.  Only non-terminal phases are tracked here;
 * terminal phases don't appear in phase-ratio calculations.
 *
 * Key format: `${direction}:${phase}`
 */
const _phaseCountSnapshot = new Map<string, number>();

function _snapshotKey(direction: string, phase: string): string {
  return `${direction}:${phase}`;
}

function _incrementPhaseSnapshot(direction: string, phase: string, delta: number): void {
  const key = _snapshotKey(direction, phase);
  _phaseCountSnapshot.set(key, Math.max((_phaseCountSnapshot.get(key) ?? 0) + delta, 0));
}

/** Build a per-phase count map for one direction from the snapshot. */
function _directionCounts(direction: string): Record<string, number> {
  const PHASES = ['announced', 'src_locked', 'dst_locked', 'secret_revealed', 'expired'];
  const out: Record<string, number> = {};
  for (const p of PHASES) {
    out[p] = _phaseCountSnapshot.get(_snapshotKey(direction, p)) ?? 0;
  }
  return out;
}

/**
 * Record lifecycle transition metrics for an order moving from one state
 * to another.  Updates:
 *  - `orderLifecycleTransitions` counter (direction, from, to)
 *  - `orderStateDuration` histogram for the time spent in the previous state
 *  - `orderCurrentState` gauge (+1 for the new state, -1 for the old state)
 *  - `ordersTotal` counter (cumulative count per status)
 *  - `orderPhaseDwellSeconds` / `orderPhaseTransitionSeconds` histograms
 *  - `orderPhaseRatio` gauges (normalised distribution across active phases)
 */
function recordTransition(
  direction: string,
  from: OrderStatus,
  to: OrderStatus,
  updatedAtSeconds: number,
): void {
  // Per-transition counter.
  orderLifecycleTransitions.inc({ direction, from, to });

  // Time in previous state: updatedAt is the timestamp the NEW state is being
  // recorded, so we approximate duration using `createdAt` in the actual
  // call sites.  This is a placeholder; the call site passes the order's
  // `updatedAt` as a proxy for when the order entered `from`.
  orderStateDuration.observe({ direction, state: from }, Math.max(Date.now() / 1000 - updatedAtSeconds, 0));

  // Phase-distribution histograms — record dwell time and transition latency.
  recordPhaseDwell(direction, from, to, updatedAtSeconds);

  // Update instantaneous state distribution.
  orderCurrentState.dec({ direction, state: from });
  orderCurrentState.inc({ direction, state: to });

  // Update module-level snapshot and recompute normalised phase ratios.
  _incrementPhaseSnapshot(direction, from, -1);
  _incrementPhaseSnapshot(direction, to, +1);
  refreshPhaseRatios(direction, _directionCounts(direction));

  // Publish the expired-order backlog (orders whose timelock has elapsed and
  // that are awaiting refund/failure) straight from the snapshot — no extra
  // DB query, always in sync with `order_current_state{state="expired"}`.
  expiredOrdersBacklog.set(
    { direction },
    _phaseCountSnapshot.get(_snapshotKey(direction, "expired")) ?? 0
  );
}

export class OrderService {
  private readonly historyCache: HistoryCache;
  private readonly sseBroker?: SseBroker;
  private readonly auditRepo?: AuditRepository;

  constructor(
    private readonly repo: OrdersRepository,
    private readonly log: Logger,
    options: { enableCache?: boolean; cacheTtlMs?: number; auditRepo?: AuditRepository; sseBroker?: SseBroker } = {},
    auditRepo?: AuditRepository
  ) {
    this.auditRepo = options.auditRepo ?? auditRepo;
    this.sseBroker = options.sseBroker;
    // Initialize cache if enabled (default: enabled)
    if (options.enableCache !== false) {
      this.historyCache = new HistoryCache(log.child({ component: 'history-cache' }), {
        ttlMs: options.cacheTtlMs
      });
    } else {
      this.historyCache = new HistoryCache(log, { ttlMs: 0 }); // Disabled cache
    }
  }

  /** Fire-and-forget audit write — never throws into the caller. */
  private audit(entry: Parameters<AuditRepository['append']>[0]): void {
    if (!this.auditRepo) return;
    this.auditRepo.append(entry).catch((err: unknown) => {
      this.log.warn({ err }, 'audit write failed (non-fatal)');
    });
  }

  /**
   * Record a new order announcement. The coordinator does NOT lock any
   * funds — it simply records the intent so the order book is visible
   * to all resolvers and the user can later attach the on-chain
   * `srcOrderId` once they have locked.
   */
  async announce(input: AnnounceInput): Promise<OrderRow> {
    // Field-shape, address and direction/chain validation is enforced by
    // `announceSchema` at the route boundary; the service only owns the
    // business-level uniqueness check below.
    const existing = await this.repo.findByHashlock(input.hashlock);
    if (existing) {
      throw new OrderValidationError(
        `An order with hashlock ${input.hashlock} already exists (publicId=${existing.publicId})`
      );
    }

    const order = await this.repo.announce(input as AnnounceOrderInput);
    setOrderId(order.publicId);
    this.log.info(
      { publicId: order.publicId, direction: order.direction, hashlock: order.hashlock },
      "order announced"
    );

    // ── Observability ───────────────────────────────────────────────────
    // The order enters the system in the "announced" state.  Since there is
    // no previous state to decrement, we only increment the new state gauge
    // and the cumulative total counter.
    ordersTotal.inc({ status: "announced", direction: order.direction });
    orderLifecycleTransitions.inc({ direction: order.direction, from: "none", to: "announced" });
    orderCurrentState.inc({ direction: order.direction, state: "announced" });

    // Track the new order in the module-level phase snapshot and refresh ratios.
    _incrementPhaseSnapshot(order.direction, "announced", +1);
    refreshPhaseRatios(order.direction, _directionCounts(order.direction));
    
    // Invalidate cache for both source and destination addresses
    this.historyCache.invalidateAddress(order.srcAddress);
    this.historyCache.invalidateAddress(order.dstAddress);

    this.audit(
      buildOrderAuditEntry("order.announced", {
        orderId: order.publicId,
        hashlock: order.hashlock,
        direction: order.direction,
        fromStatus: null,
        toStatus: "announced",
        srcChain: order.srcChain,
        dstChain: order.dstChain,
        requestId: getRequestId()
      })
    );

    return order;
  }

  get(publicId: string): Promise<OrderRow | null> {
    setOrderId(publicId);
    return this.repo.findByPublicId(publicId);
  }

  history(address: string, limit?: number, offset?: number): Promise<OrderRow[]> {
    const finalLimit = Math.min(
      Math.max(limit ?? PAGINATION_POLICY.ordersHistory.defaultSize, 1),
      PAGINATION_POLICY.ordersHistory.maxSize,
    );
    const finalOffset = Math.max(offset ?? 0, 0);

    // Use cache for offset-based pages as well by encoding offset into the cursor string
    const cursorForCache = `offset:${finalOffset}`;
    const cached = this.historyCache.get(address, finalLimit, cursorForCache);
    if (cached) {
      this.log.debug({ address, limit: finalLimit, offset: finalOffset }, "Cache hit for offset history request");
      return Promise.resolve(cached.orders);
    }

    return this.repo.findByAddress(address, finalLimit, finalOffset).then((rows) => {
      if (rows.length > 0) {
        // store a synthetic OrderHistoryResult for uniformity
        this.historyCache.set(address, finalLimit, cursorForCache, { orders: rows, nextCursor: null });
      }
      return rows;
    });
  }

  /**
   * Get order history for an address using cursor-based pagination.
   * More efficient and consistent than offset pagination for large datasets.
   */
  async historyWithCursor(
    address: string,
    limit: number = PAGINATION_POLICY.ordersHistory.defaultSize,
    cursor?: string,
  ): Promise<OrderHistoryResult> {
    // Enforce sane limits at service boundary
    const finalLimit = Math.min(Math.max(limit, 1), PAGINATION_POLICY.ordersHistory.maxSize);

    // Check cache first (cache key uses finalLimit)
    const cached = this.historyCache.get(address, finalLimit, cursor);
    if (cached) {
      this.log.debug({ address, limit: finalLimit, cursor: cursor || 'first' }, "Cache hit for history request");
      return cached;
    }

    // Cache miss - fetch from database
    this.log.debug({ address, limit: finalLimit, cursor: cursor || 'first' }, "Cache miss for history request");
    const result = await this.repo.findByAddressWithCursor(address, finalLimit, cursor);

    // Cache the result (only cache non-empty pages to avoid caching many empty results)
    if (result.orders.length > 0) {
      this.historyCache.set(address, finalLimit, cursor, result);
    }

    return result;
  }

  findByHashlock(hashlock: string): Promise<OrderRow | null> {
    return this.repo.findByHashlock(hashlock);
  }

  findBySrcOrderId(chain: Chain, orderId: string): Promise<OrderRow | null> {
    return this.repo.findBySrcOrderId(chain, orderId);
  }

  async recordSrcLock(input: {
    publicId: string;
    orderId: string;
    txHash: string;
    blockNumber: number;
    timelock: number;
    actor?: MutationActor;
    /** Trusted chain-observation timestamp from the listener, in milliseconds. */
    observedAtMs?: number;
  }): Promise<void> {
    setOrderId(input.publicId);
    const actor = input.actor ?? "system";
    const order = await this.repo.findByPublicId(input.publicId);
    if (!order) throw new OrderValidationError(`unknown order ${input.publicId}`);

    // Idempotency check
    if (order.srcOrderId === input.orderId && order.srcLockTx === input.txHash) {
      this.log.info({ publicId: input.publicId, srcOrderId: input.orderId }, "duplicate src lock ignored");
      return;
    }
    if (
      order.srcOrderId !== null &&
      (order.srcOrderId !== input.orderId || order.srcLockTx !== input.txHash)
    ) {
      throw new OrderValidationError(
        `conflicting src lock for ${input.publicId}: existing=${order.srcOrderId}/${order.srcLockTx} incoming=${input.orderId}/${input.txHash}`
      );
    }

    // Terminal-state guard — a replay or late event must not back-fill src lock
    // data onto an order that has already reached a terminal state.
    if (isTerminal(order.status)) {
      throw new OrderValidationError(
        `cannot record src lock for terminal order ${input.publicId} (status=${order.status})`
      );
    }

    if (!isKnownTransition(order.status, "src_locked") && order.status !== "src_locked") {
      throw new OrderValidationError(`cannot record src lock from status ${order.status}`);
    }
    await this.repo.recordSrcLock(input);
    // The durable write above is the API-visibility boundary. Only listeners
    // that supply a trusted observation timestamp are measured.
    observeEventToApiFreshness(order.srcChain, input.observedAtMs);
    if (input.blockNumber > 0) {
      await this.repo.updateOrderCursor(input.publicId, order.srcChain, input.blockNumber);
    }
    this.log.info({ publicId: input.publicId, srcOrderId: input.orderId }, "src lock recorded");

    // ── Observability ───────────────────────────────────────────────────
    recordTransition(order.direction, order.status, "src_locked", order.updatedAt);
    ordersTotal.inc({ status: "src_locked", direction: order.direction });

    // ── SSE broadcast ───────────────────────────────────────────────────
    this.sseBroker?.broadcast(
      input.publicId,
      buildOrderCreatedPayload({ ...order, srcLockTx: input.txHash, srcLockBlock: input.blockNumber, srcTimelock: input.timelock }),
    );

    // Invalidate cache for both addresses since order status changed
    this.historyCache.invalidateAddress(order.srcAddress);
    this.historyCache.invalidateAddress(order.dstAddress);

    this.audit(
      buildOrderAuditEntry("order.src_locked", {
        orderId: input.publicId,
        hashlock: order.hashlock,
        direction: order.direction,
        fromStatus: order.status,
        toStatus: "src_locked",
        srcChain: order.srcChain,
        dstChain: order.dstChain,
        txHash: input.txHash,
        blockNumber: input.blockNumber,
        detail: `actor=${actor}`,
        requestId: getRequestId()
      })
    );
  }

  async recordDstLock(input: {
    publicId: string;
    orderId: string;
    txHash: string;
    blockNumber: number;
    timelock: number;
    resolver: string | null;
    actor?: MutationActor;
  }): Promise<void> {
    setOrderId(input.publicId);
    const actor = input.actor ?? "system";
    const order = await this.repo.findByPublicId(input.publicId);
    if (!order) throw new OrderValidationError(`unknown order ${input.publicId}`);

    // Idempotency check — exact duplicate is a no-op.
    if (order.dstOrderId === input.orderId && order.dstLockTx === input.txHash) {
      this.log.info({ publicId: input.publicId, dstOrderId: input.orderId }, "duplicate dst lock ignored");
      return;
    }

    // Conflict detection — a different dstOrderId or txHash means two
    // listeners (or a replay) are trying to record conflicting dst lock data.
    // The first write wins; later conflicting writes are rejected with a
    // structured error so callers can emit the appropriate metric.
    if (
      order.dstOrderId !== null &&
      (order.dstOrderId !== input.orderId || order.dstLockTx !== input.txHash)
    ) {
      throw new OrderValidationError(
        `conflicting dst lock for ${input.publicId}: existing=${order.dstOrderId}/${order.dstLockTx} incoming=${input.orderId}/${input.txHash}`
      );
    }

    // Terminal-state guard — once an order reaches completed/refunded/failed
    // it must not be moved backwards by a late dst-lock event.
    if (isTerminal(order.status)) {
      throw new OrderValidationError(
        `cannot record dst lock for terminal order ${input.publicId} (status=${order.status})`
      );
    }

    if (!isKnownTransition(order.status, "dst_locked") && order.status !== "dst_locked") {
      throw new OrderValidationError(`cannot record dst lock from status ${order.status}`);
    }
    await this.repo.recordDstLock(input);
    if (input.blockNumber > 0) {
      await this.repo.updateOrderCursor(input.publicId, order.dstChain, input.blockNumber);
    }
    this.log.info({ publicId: input.publicId, dstOrderId: input.orderId, resolver: input.resolver }, "dst lock recorded");

    // ── Observability ───────────────────────────────────────────────────
    recordTransition(order.direction, order.status, "dst_locked", order.updatedAt);
    ordersTotal.inc({ status: "dst_locked", direction: order.direction });

    // ── SSE broadcast ───────────────────────────────────────────────────
    this.sseBroker?.broadcast(
      input.publicId,
      buildOrderClaimedPayload({
        ...order,
        status: "dst_locked",
        dstLockTx: input.txHash,
        dstLockBlock: input.blockNumber,
        dstTimelock: input.timelock,
        resolverAddress: input.resolver,
      }),
    );

    // Invalidate cache for both addresses since order status changed
    this.historyCache.invalidateAddress(order.srcAddress);
    this.historyCache.invalidateAddress(order.dstAddress);

    if (input.resolver) {
      // Resolver addresses are identifiers: keep them in redacted audit
      // records, never in a Prometheus label (unbounded cardinality + privacy).
      resolverLockActionsTotal.inc({ action: "dst_lock" });
    }

    this.audit(
      buildOrderAuditEntry("order.dst_locked", {
        orderId: input.publicId,
        hashlock: order.hashlock,
        direction: order.direction,
        fromStatus: order.status,
        toStatus: "dst_locked",
        srcChain: order.srcChain,
        dstChain: order.dstChain,
        txHash: input.txHash,
        blockNumber: input.blockNumber,
        resolverAddress: input.resolver ?? undefined,
        detail: `actor=${actor}`,
        requestId: getRequestId()
      })
    );
  }

  async recordSecret(publicId: string, preimage: string, txHash: string, encVersion: number | null = null, actor: MutationActor = "system"): Promise<void> {
    setOrderId(publicId);
    const order = await this.repo.findByPublicId(publicId);
    if (!order) throw new OrderValidationError(`unknown order ${publicId}`);

    // Idempotency check
    if (order.preimage === preimage) {
      this.log.info({ publicId }, "duplicate secret ignored");
      return;
    }
    if (order.preimage !== null && order.preimage !== preimage) {
      throw new OrderValidationError(
        `conflicting preimage for ${publicId}: existing=${order.preimage} incoming=${preimage}`
      );
    }

    // Terminal-state guard — once completed/refunded/failed the secret is
    // already known or irrelevant; reject to preserve determinism.
    if (isTerminal(order.status)) {
      throw new OrderValidationError(
        `cannot record secret for terminal order ${publicId} (status=${order.status})`
      );
    }

    if (!isKnownTransition(order.status, "secret_revealed") && order.status !== "secret_revealed") {
      throw new OrderValidationError(`cannot record secret from status ${order.status}`);
    }
    await this.repo.recordSecretRevealed({ publicId, preimage, txHash, encVersion });
    this.log.info({ publicId }, "secret recorded");

    // ── Observability ───────────────────────────────────────────────────
    recordTransition(order.direction, order.status, "secret_revealed", order.updatedAt);
    ordersTotal.inc({ status: "secret_revealed", direction: order.direction });

    // ── SSE broadcast ───────────────────────────────────────────────────
    this.sseBroker?.broadcast(
      publicId,
      buildSecretRevealedPayload(publicId, preimage, txHash),
    );

    // Invalidate cache for both addresses since order status changed
    this.historyCache.invalidateAddress(order.srcAddress);
    this.historyCache.invalidateAddress(order.dstAddress);

    this.audit(
      buildOrderAuditEntry("order.secret_revealed", {
        orderId: publicId,
        hashlock: order.hashlock,
        direction: order.direction,
        fromStatus: order.status,
        toStatus: "secret_revealed",
        srcChain: order.srcChain,
        dstChain: order.dstChain,
        txHash,
        detail: `actor=${actor}`,
        requestId: getRequestId()
      })
    );
  }

  async markStatus(publicId: string, status: OrderRow["status"], actor: MutationActor = "system"): Promise<void> {
    setOrderId(publicId);
    const order = await this.repo.findByPublicId(publicId);
    if (!order) throw new OrderValidationError(`unknown order ${publicId}`);

    // Idempotency check
    if (order.status === status) {
      this.log.info({ publicId, status }, "duplicate status update ignored");
      return;
    }

    // Terminal-state guard — explicit early error with a clear message rather
    // than relying on canTransition returning false, which would produce a
    // generic "cannot transition" message that conflates this case with
    // out-of-order events.
    if (isTerminal(order.status)) {
      throw new OrderValidationError(
        `cannot transition terminal order ${publicId} from ${order.status} to ${status}`
      );
    }

    if (!isKnownTransition(order.status, status)) {
      throw new OrderValidationError(`cannot transition from ${order.status} to ${status}`);
    }
    await this.repo.setStatus(publicId, status);
    this.log.info({ publicId, status }, "status updated");

    // ── Observability ───────────────────────────────────────────────────
    recordTransition(order.direction, order.status, status, order.updatedAt);
    ordersTotal.inc({ status, direction: order.direction });

    // Record end-to-end swap completion time when an order reaches a terminal
    // state. `order.createdAt` is unix seconds (as stored in SQLite).
    if (status === "completed" || status === "refunded" || status === "failed") {
      recordSwapCompletion(order.direction, status, order.createdAt);
    }

    // ── SSE broadcast ───────────────────────────────────────────────────
    if (status === "refunded") {
      this.sseBroker?.broadcast(publicId, buildOrderRefundedPayload(publicId));
    } else {
      this.sseBroker?.broadcast(
        publicId,
        buildStatusChangedPayload(publicId, status, order.status),
      );
    }

    // Invalidate cache for both addresses since order status changed
    this.historyCache.invalidateAddress(order.srcAddress);
    this.historyCache.invalidateAddress(order.dstAddress);

    const eventType =
      status === "refunded"
        ? "order.refunded"
        : status === "completed"
          ? "order.completed"
          : status === "expired"
            ? "order.expired"
            : "order.failed";
    this.audit(
      buildOrderAuditEntry(eventType, {
        orderId: publicId,
        hashlock: order.hashlock,
        direction: order.direction,
        fromStatus: order.status,
        toStatus: status,
        srcChain: order.srcChain,
        dstChain: order.dstChain,
        detail: `actor=${actor}`,
        requestId: getRequestId()
      })
    );
  }

  async rollbackSrcLock(publicId: string): Promise<void> {
    await this.repo.rollbackSrcLock(publicId);
    this.log.warn({ publicId }, "rolled back src lock");
    this.audit(buildOrderAuditEntry('order.src_lock_rolled_back', {
      orderId: publicId,
      hashlock: '',
      direction: '',
      fromStatus: 'src_locked',
      toStatus: 'announced',
      srcChain: '',
      dstChain: '',
      detail: 'reorg or duplicate event triggered rollback',
      requestId: getRequestId(),
    }));
  }

  async rollbackDstLock(publicId: string): Promise<void> {
    await this.repo.rollbackDstLock(publicId);
    this.log.warn({ publicId }, "rolled back dst lock");
    this.audit(buildOrderAuditEntry('order.dst_lock_rolled_back', {
      orderId: publicId,
      hashlock: '',
      direction: '',
      fromStatus: 'dst_locked',
      toStatus: 'src_locked',
      srcChain: '',
      dstChain: '',
      detail: 'reorg or duplicate event triggered rollback',
      requestId: getRequestId(),
    }));
  }

  async getLastProcessedBlock(chain: Chain): Promise<number> {
    return this.repo.getLastProcessedBlock(chain);
  }

  async getChainCursor(chain: Chain, source = ""): Promise<number> {
    return this.repo.getChainCursor(chain, source);
  /**
   * #734: claim an event's idempotence key in the durable ledger.
   *
   * Returns true when the caller owns the event and should apply it; false when
   * a previous reconciler run already claimed it.  Unlike the reconciler's
   * in-memory `EventSeenSet`, this survives a restart, which is what makes a
   * repeated replay of the same event sequence a storage-layer no-op.
   */
  async claimEvent(input: {
    eventKey: string;
    chain: "ethereum" | "soroban" | "solana";
    eventType: "OrderCreated" | "OrderClaimed" | "OrderRefunded";
    orderId?: number | null;
  }): Promise<boolean> {
    return this.repo.claimEvent(input);
  }

  /**
   * Read-only check of the durable idempotence ledger. The reconciler uses it
   * to skip events a previous run finished, and claims an event only after its
   * order mutation is durable (see `claimEvent`).
   */
  async hasProcessedEvent(eventKey: string): Promise<boolean> {
    return this.repo.hasProcessedEvent(eventKey);
  }

  async getChainCursor(chain: Chain): Promise<number> {
    return this.repo.getChainCursor(chain);
  }

  async setChainCursor(chain: Chain, position: number, source = ""): Promise<void> {
    return this.repo.setChainCursor(chain, position, source);
  }

  async advanceOrderLedgerCursor(
    publicId: string,
    update: {
      lastEthBlock?: number;
      lastSorobanLedger?: number;
      lastSolanaSlot?: number;
    }
  ): Promise<void> {
    return this.repo.advanceOrderLedgerCursor(publicId, update);
  }

  async getReconciliationCursorState(limit = 200): Promise<{
    chainCursors: Array<{ chain: Chain; source: string; position: number; updatedAt: number }>;
    orderCursors: Array<{
      publicId: string;
      status: string;
      lastEthBlock: number | null;
      lastSorobanLedger: number | null;
      lastSolanaSlot: number | null;
      updatedAt: number;
    }>;
  }> {
    const [chainCursors, orderCursors] = await Promise.all([
      this.repo.listChainCursors(),
      this.repo.listOrderLedgerCursors(limit),
    ]);
    return { chainCursors, orderCursors };
  }

  async updateOrderCursor(publicId: string, chain: Chain, position: number): Promise<void> {
    return this.repo.updateOrderCursor(publicId, chain, position);
  }

  async getMinActiveOrderCursor(chain: Chain): Promise<number | null> {
    return this.repo.getMinActiveOrderCursor(chain);
  }

  // ── Soroban listener checkpoints ──────────────────────────────────────────
  // Thin delegators over the persistence adapter so the Soroban listener can
  // load/persist its durable checkpoint without a direct database handle,
  // mirroring the getChainCursor/setChainCursor pattern above.

  getSorobanCheckpoint(contractId: string): Promise<SorobanCheckpoint | null> {
    return this.repo.getSorobanCheckpoint(contractId);
  }

  saveSorobanCheckpoint(input: {
    contractId: string;
    lastSafeLedger: number;
    effectiveCursor: string | null;
    recoveryMarker: SorobanRecoveryMarker;
  }): Promise<void> {
    return this.repo.saveSorobanCheckpoint(input);
  }

  markSorobanRecovery(
    contractId: string,
    marker: SorobanRecoveryMarker
  ): Promise<number> {
    return this.repo.markSorobanRecovery(contractId, marker);
  }

  findOrdersMissingSecret(): Promise<
    { publicId: string; srcOrderId: string | null; hashlock: string; status: string }[]
  > {
    return this.repo.findOrdersMissingSecret();
  }

  /**
   * Scan for orders whose timelock has passed and mark them `expired`.
   *
   * This is **timelock-based expiry** — distinct from stale-cleanup (which
   * archives orphaned announced orders that never received a source lock).
   * Timelock-based expiry operates on `src_locked`, `dst_locked`, and
   * `secret_revealed` orders whose timelock has elapsed; the order can still
   * transition to `refunded` or `failed` afterwards.
   *
   * The scan deliberately skips terminal orders (completed / refunded / failed)
   * — see `findExpiredCandidates`.
   *
   * Returns the number of orders successfully transitioned to `expired`.
   */
  async expireStaleOrders(nowSeconds?: number): Promise<number> {
    const now = nowSeconds ?? utcNowSeconds();
    const candidates = await this.repo.findExpiredCandidates(now);
    let count = 0;
    for (const order of candidates) {
      // Fast idempotency path: if the order is already expired, skip it and
      // emit a metric rather than calling markStatus (which would throw).
      if (order.status === "expired") {
        ordersExpiredSkippedTotal.inc();
        this.log.debug(
          { publicId: order.publicId },
          "expireStaleOrders: order already expired — skipping (idempotent)"
        );
        continue;
      }

      // Terminal state guard: the candidate query should never return terminal
      // orders, but defend in depth.  If one slips through, skip with a metric
      // rather than throwing into the scan loop.
      if (isTerminal(order.status)) {
        ordersExpiredTerminalSkippedTotal.inc();
        this.log.warn(
          { publicId: order.publicId, status: order.status },
          "expireStaleOrders: candidate is already terminal — skipping (candidate query drift)"
        );
        continue;
      }

      // Shared transition table guard: only expire states the authoritative
      // lifecycle table allows to move to `expired`.
      if (!canTransition(order.status, "expired")) {
        ordersExpiredSkippedTotal.inc();
        this.log.debug(
          { publicId: order.publicId, status: order.status },
          "expireStaleOrders: transition to expired not permitted by shared table — skipping"
        );
        continue;
      }

      try {
        await this.markStatus(order.publicId, "expired", "expiry_scan");
        this.log.info(
          { publicId: order.publicId, status: order.status },
          "order marked expired by timelock (expireStaleOrders)"
        );
        count++;
      } catch (err: any) {
        this.log.warn(
          { publicId: order.publicId, err: err?.message },
          "expireStaleOrders: cannot expire order — skipping"
        );
      }
    }
    return count;
  }

  /**
   * Get cache statistics for monitoring
   */
  getCacheStats() {
    return this.historyCache.getStats();
  }

  /**
   * Cleanup resources
   */
  destroy(): void {
    this.historyCache.destroy();
  }
}
