import { Registry, Counter, Gauge, Histogram, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();

collectDefaultMetrics({ register: registry, prefix: 'coordinator_' });

// ── Rate-limit & abuse analytics ──────────────────────────────────────────────

/** Rate-limit decision (pass vs block) per route */
export const rateLimitDecisions = new Counter({
  name: 'coordinator_rate_limit_decisions_total',
  help: 'Rate-limit decisions by route and outcome (pass|block)',
  labelNames: ['route', 'decision'] as const,
  registers: [registry],
});

/** How close a request got to the limit (0 = empty bucket, 1 = at limit) */
export const rateLimitWindowUsage = new Histogram({
  name: 'coordinator_rate_limit_window_usage_ratio',
  help: 'Bucket fullness ratio when each request arrives (0–1)',
  labelNames: ['route'] as const,
  buckets: [0.25, 0.5, 0.75, 0.9, 0.95, 0.99, 1],
  registers: [registry],
});

/** Blocked IPs *actively* rate-limited in the last window (tracked by abuse detector) */
export const rateLimitActiveBlocks = new Gauge({
  name: 'coordinator_rate_limit_active_blocks',
  help: 'Number of unique IPs currently rate-limited by route',
  labelNames: ['route'] as const,
  registers: [registry],
});

/** IPs that hit rate limits on ≥2 distinct routes within the abuse window */
export const rateLimitMultiRouteAbusers = new Gauge({
  name: 'coordinator_rate_limit_multi_route_abusers',
  help: 'IPs hitting rate limits on multiple routes (enumeration signal)',
  registers: [registry],
});

/** Total orders by status and direction labels */
export const ordersTotal = new Counter({
  name: 'coordinator_orders_total',
  help: 'Total number of orders by status and direction',
  labelNames: ['status', 'direction'] as const,
  registers: [registry],
});

/** Database query duration histogram */
export const dbQueryDuration = new Histogram({
  name: 'coordinator_db_query_duration_seconds',
  help: 'Duration of database queries in seconds',
  labelNames: ['operation'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5],
  registers: [registry],
});

/**
 * Named-query duration histogram.
 *
 * Supplements `dbQueryDuration` (which only carries an `operation` label of
 * `"run"`, `"get"`, or `"all"`) with per-query names so operators can isolate
 * which background-job query is contributing to DB latency.
 *
 * Current query names:
 *   stale_announced    — findStaleAnnounced (stale-cleanup background job)
 *   expired_candidates — findExpiredCandidates (expiry-scan background job)
 *   missing_secret     — findOrdersMissingSecret (secret-recovery background job)
 */
export const dbNamedQueryDuration = new Histogram({
  name: 'coordinator_db_named_query_duration_seconds',
  help: 'Duration of named DB queries in seconds',
  labelNames: ['query_name'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [registry],
});

/** Repository transaction retries by operation */
export const repositoryTransactionRetries = new Counter({
  name: 'coordinator_repository_transaction_retries_total',
  help: 'Number of repository transaction retries by operation',
  labelNames: ['operation'] as const,
  registers: [registry],
});

/** Repository transaction deadlocks */
export const repositoryTransactionDeadlocks = new Counter({
  name: 'coordinator_repository_transaction_deadlocks_total',
  help: 'Number of repository transaction deadlocks detected',
  registers: [registry],
});

// ── Database pool & query latency metrics (#1112) ─────────────────────────────

/**
 * Active database connections currently in use by queries.
 *
 * PostgreSQL: pool.totalCount - pool.idleCount
 * SQLite: always 1 (single-connection synchronous mode)
 *
 * Alert when this approaches the pool size limit to detect connection saturation.
 */
export const dbPoolActiveConnections = new Gauge({
  name: 'coordinator_db_pool_active_connections',
  help: 'Number of active database connections currently executing queries',
  registers: [registry],
});

/**
 * Idle database connections in the pool available for new queries.
 *
 * PostgreSQL: pool.idleCount
 * SQLite: N/A (not applicable for synchronous single-connection mode)
 *
 * A sustained value of 0 indicates pool exhaustion.
 */
export const dbPoolIdleConnections = new Gauge({
  name: 'coordinator_db_pool_idle_connections',
  help: 'Number of idle database connections available in the pool',
  registers: [registry],
});

/**
 * Total size of the database connection pool.
 *
 * PostgreSQL: pool.totalCount
 * SQLite: 1
 */
export const dbPoolTotalConnections = new Gauge({
  name: 'coordinator_db_pool_total_connections',
  help: 'Total configured size of the database connection pool',
  registers: [registry],
});

/**
 * Database pool connection wait time in seconds.
 *
 * Measures the time a query waits for an available connection when the pool
 * is saturated. Only emitted for PostgreSQL (pg Pool); SQLite operations
 * do not wait for connections.
 *
 * Alert when p95 > 100ms to detect pool saturation before query failures occur.
 */
export const dbPoolWaitDuration = new Histogram({
  name: 'coordinator_db_pool_wait_duration_seconds',
  help: 'Time spent waiting for an available database connection from the pool',
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [registry],
});

/**
 * Representative query latency by bounded category.
 *
 * Categories are defined to avoid high cardinality (no order IDs or SQL text):
 *   - order_insert     — INSERT INTO orders
 *   - order_update     — UPDATE orders WHERE public_id = ?
 *   - order_select_one — SELECT FROM orders WHERE <single row lookup>
 *   - order_scan       — SELECT FROM orders WHERE <multi-row scan>
 *   - audit_insert     — INSERT INTO audit_log
 *   - secret_insert    — INSERT INTO secrets
 *   - event_claim      — INSERT INTO processed_events (dedup guard)
 *   - cursor_update    — UPDATE orders SET last_X_block
 *   - maintenance      — Scheduled cleanup/expiry queries
 *
 * Use this to distinguish slow queries from connection saturation:
 *   - High `dbPoolWaitDuration` + normal `dbQueryCategoryDuration` → pool too small
 *   - Normal wait + high category duration → query needs optimization
 */
export const dbQueryCategoryDuration = new Histogram({
  name: 'coordinator_db_query_category_duration_seconds',
  help: 'Database query latency by bounded category (avoids high cardinality)',
  labelNames: ['category'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [registry],
});

/** Last block number seen by each listener */
export const listenerLastBlock = new Gauge({
  name: 'coordinator_listener_last_block',
  help: 'Most recent block processed by each chain listener',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/** Coordinator dependency health mode exposed for operators and dashboards */
export const coordinatorDependencyHealth = new Gauge({
  name: 'coordinator_dependency_health',
  help: 'Current coordinator dependency health mode (healthy=1, partially_healthy=1, degraded=1)',
  labelNames: ['mode'] as const,
  registers: [registry],
});

/** Latest chain head observed by each listener */
export const listenerHeadBlock = new Gauge({
  name: 'coordinator_listener_head_block',
  help: 'Most recent chain head observed by each listener',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/** Difference between the observed chain head and processed listener block */
export const listenerLagBlocks = new Gauge({
  name: 'coordinator_listener_lag_blocks',
  help: 'Current listener lag in blocks, ledgers, or slots by chain',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/**
 * Event-to-API freshness: time from a trusted chain observation timestamp to
 * the durable order transition that makes the event visible via the API.
 * Only `chain` is a label — never an order ID, wallet, or signature.
 */
export const eventToApiFreshnessSeconds = new Histogram({
  name: 'coordinator_event_to_api_freshness_seconds',
  help: 'Seconds from trusted chain event observation to durable coordinator API visibility, by chain',
  labelNames: ['chain'] as const,
  buckets: [1, 5, 15, 30, 60, 120, 300, 600, 1800],
  registers: [registry],
});

/**
 * Record freshness only when the caller supplies a trustworthy observation
 * timestamp (e.g. the listener's finalized-event observation). Missing,
 * future, or implausibly old timestamps are skipped rather than guessed.
 */
export function observeEventToApiFreshness(
  chain: string,
  observedAtMs: number | undefined,
  nowMs = Date.now()
): void {
  if (!Number.isFinite(observedAtMs) || observedAtMs === undefined) return;
  const ageMs = nowMs - observedAtMs;
  // Skew guard: reject future timestamps and observations older than 24 h.
  if (ageMs < 0 || ageMs > 86_400_000) return;
  eventToApiFreshnessSeconds.observe({ chain }, ageMs / 1000);
}

/** Event processing duration per chain and event type */
export const listenerEventProcessingDuration = new Histogram({
  name: 'coordinator_listener_event_processing_duration_seconds',
  help: 'Duration spent processing listener event batches',
  labelNames: ['chain', 'event'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

export function recordListenerProgress(
  chain: string,
  processedBlock: number,
  headBlock = processedBlock
): void {
  listenerLastBlock.set({ chain }, processedBlock);
  listenerHeadBlock.set({ chain }, headBlock);
  listenerLagBlocks.set({ chain }, Math.max(headBlock - processedBlock, 0));
}

export function observeListenerEventProcessing(
  chain: string,
  event: string,
  startedAtMs: number
): void {
  listenerEventProcessingDuration.observe(
    { chain, event },
    Math.max(Date.now() - startedAtMs, 0) / 1000
  );
}

// ── Soroban listener checkpoint / replay-recovery metrics ─────────────────────
//
// These expose the durable checkpoint & replay-recovery subsystem of the
// Soroban event listener (see coordinator/src/listeners/soroban-listener.ts).

/**
 * Soroban listener checkpoint persistence attempts, by result.
 *
 * `result` is `success` or `failure`.  A rising failure rate means the
 * listener can no longer durably record its safe resume point — after a
 * restart it would fall back to scanning near the chain tip and rely on the
 * periodic reconciler to backfill, so this is an actionable alert.
 */
export const listenerCheckpointPersistTotal = new Counter({
  name: "coordinator_listener_checkpoint_persist_total",
  help: "Soroban listener checkpoint persistence attempts by chain and result (success|failure)",
  labelNames: ["chain", "result"] as const,
  registers: [registry],
});

/**
 * Last safe ledger durably persisted in the Soroban listener checkpoint.
 *
 * This is the point the listener would resume from on the next restart.  It
 * should track just behind the chain head during steady-state operation; a
 * flat value while the head advances indicates a stalled or crashed listener.
 */
export const listenerCheckpointLedger = new Gauge({
  name: "coordinator_listener_checkpoint_ledger",
  help: "Last safe ledger persisted in the Soroban listener checkpoint, by chain",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * Size, in ledgers, of the most recent bounded replay/recovery window scanned
 * by the listener after a restart, stale cursor, or gap condition.
 *
 * A large window after a restart is expected (the coordinator was offline); a
 * large window during steady-state operation indicates repeated cursor resets.
 */
export const listenerReplayWindowLedgers = new Gauge({
  name: "coordinator_listener_replay_window_ledgers",
  help: "Ledger span covered by the most recent Soroban listener replay/recovery pass, by chain",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * Events applied by the Soroban listener's replay/recovery path, by mutation.
 *
 * `mutation` values mirror the workflow policy: `src_lock`, `secret_reveal`,
 * `refund`.  Distinct from live-path processing so operators can see exactly
 * what a post-restart recovery reconciled.
 */
export const listenerReplayEventsTotal = new Counter({
  name: "coordinator_listener_replay_events_total",
  help: "Events applied during Soroban listener replay/recovery, by chain and mutation",
  labelNames: ["chain", "mutation"] as const,
  registers: [registry],
});

/**
 * Bounded replay/recovery runs performed by the Soroban listener, by result.
 *
 * `result` is `success` or `failure`.  A recovery run is triggered on startup
 * from a checkpoint marked for replay, or in-loop after a stale cursor / gap.
 */
export const listenerRecoveryRunsTotal = new Counter({
  name: "coordinator_listener_recovery_runs_total",
  help: "Soroban listener bounded replay/recovery runs by chain and result (success|failure)",
  labelNames: ["chain", "result"] as const,
  registers: [registry],
});

/**
 * Soroban listener cursor resets, by reason.
 *
 * `reason` values:
 *  - `stale_cursor`  the RPC node no longer recognises our cursor.
 *  - `ledger_gap`    the cursor jumped forward by more than the gap threshold.
 *  - `restart`       a persisted checkpoint marked pending replay on startup.
 *
 * A sustained non-zero rate for `stale_cursor` or `ledger_gap` points at an
 * unhealthy or inconsistent RPC node.
 */
export const listenerCursorResetsTotal = new Counter({
  name: "coordinator_listener_cursor_resets_total",
  help: "Soroban listener cursor resets by chain and reason (stale_cursor|ledger_gap|restart)",
  labelNames: ["chain", "reason"] as const,
  registers: [registry],
});

/**
 * Soroban listener RPC page-fetch failures, by reason.
 *
 * `reason` values:
 *  - `timeout`       the RPC page fetch exceeded its deadline.
 *  - `cursor_expired` the RPC node rejected our cursor as expired/unknown.
 *  - `rpc_error`     any other transport or RPC-level failure.
 *
 * A failed page fetch MUST NOT advance the durable checkpoint or cursor; the
 * listener retries from the last known-good position.  Alert when the failure
 * rate for a chain is sustained: the listener is not making progress and the
 * reconciler will have to backfill once the RPC recovers.
 *
 * Operator recovery action: verify the Soroban RPC endpoint is reachable and
 * healthy; if `cursor_expired` persists, the listener will perform a bounded
 * replay from the last durable checkpoint (see `listenerReplayWindowLedgers`).
 */
export const listenerRpcFetchFailuresTotal = new Counter({
  name: "coordinator_listener_rpc_fetch_failures_total",
  help: "Soroban listener RPC page-fetch failures by chain and reason (timeout|cursor_expired|rpc_error)",
  labelNames: ["chain", "reason"] as const,
  registers: [registry],
});

/** HTTP request duration histogram */
export const httpRequestDuration = new Histogram({
  name: 'coordinator_http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

/** End-to-end swap completion latency in seconds */
export const swapDuration = new Histogram({
  name: 'coordinator_swap_duration_seconds',
  help: 'Time from order announcement to terminal state (completed or refunded)',
  labelNames: ['direction', 'outcome'] as const,
  buckets: [30, 60, 120, 180, 300, 600, 900, 1800, 3600],
  registers: [registry],
});

/** Active orders currently in flight */
export const activeOrders = new Gauge({
  name: 'coordinator_active_orders',
  help: 'Number of orders not yet in a terminal state',
  labelNames: ['direction'] as const,
  registers: [registry],
});

/**
 * Order lifecycle transitions counter.
 *
 * Records every successful order status transition with the direction,
 * source state, and destination state.  Enables dashboards showing
 * the flow of orders through the state machine, conversion funnels,
 * and anomaly detection (e.g. unexpected surge of `announced→failed`).
 */
export const orderLifecycleTransitions = new Counter({
  name: 'coordinator_order_lifecycle_transitions_total',
  help: 'Total successful order lifecycle transitions by direction and (from→to) state pair',
  labelNames: ['direction', 'from', 'to'] as const,
  registers: [registry],
});

/**
 * Duration an order spent in a given non-terminal state before transitioning.
 *
 * Measured as the wall-clock time (seconds) between the last state change
 * and the current transition.  Use this to build heatmaps of state dwell
 * times and alert on abnormally long lock periods.
 *
 * Only recorded when transitioning OUT of a state, so the initial
 * `announced` state is captured on the first transition.
 */
export const orderStateDuration = new Histogram({
  name: 'coordinator_order_state_duration_seconds',
  help: 'Wall-clock seconds an order spent in a given state before transitioning',
  labelNames: ['direction', 'state'] as const,
  buckets: [5, 10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200],
  registers: [registry],
});

/**
 * Invalid transition attempts counter.
 *
 * Incremented whenever an order tries to transition from one status to
 * another in a way that violates the state machine rules.  A non-zero
 * rate indicates a bug in the listener or manual operator action.
 */
export const orderInvalidTransitions = new Counter({
  name: 'coordinator_order_invalid_transitions_total',
  help: 'Total invalid state transition attempts by (from→to) pair',
  labelNames: ['from', 'to'] as const,
  registers: [registry],
});

/**
 * Current order state distribution.
 *
 * A gauge set per (direction, status) pair reflecting the instantaneous
 * count of orders in each state.  Useful for at-a-glance dashboards and
 * alerting on orders stuck in intermediate states.
 */
export const orderCurrentState = new Gauge({
  name: 'coordinator_order_current_state',
  help: 'Instantaneous count of orders in each state by direction',
  labelNames: ['direction', 'state'] as const,
  registers: [registry],
});

/** Reconciliation runs by result */
export const reconciliationRuns = new Counter({
  name: 'coordinator_reconciliation_runs_total',
  help: 'Total reconciliation runs by result (success|failure)',
  labelNames: ['result'] as const,
  registers: [registry],
});

/** Reconciliation errors */
export const reconciliationErrors = new Counter({
  name: 'coordinator_reconciliation_errors_total',
  help: 'Total reconciliation run failures',
  registers: [registry],
});

/** Unix timestamp of last completed reconciliation run */
export const reconciliationLastRun = new Gauge({
  name: 'coordinator_reconciliation_last_run_timestamp_seconds',
  help: 'Unix timestamp of the most recent reconciliation run',
  registers: [registry],
});

/**
 * Unix timestamp of the last SUCCESSFUL reconciliation run.
 *
 * Updated only when a reconciliation run completes without fatal errors.
 * Remains unchanged on failed runs, allowing operators to alert when the
 * reconciler has not successfully scanned chain events within the expected
 * interval.
 *
 * Alert threshold = configured schedule + startup window (e.g. 5 min cron + 2 min startup = 7 min)
 */
export const reconciliationLastSuccessTimestamp = new Gauge({
  name: 'coordinator_reconciliation_last_success_timestamp_seconds',
  help: 'Unix timestamp of the most recent successful reconciliation run',
  registers: [registry],
});

/** Total events replayed by reconciler */
export const reconciliationEventsReplayed = new Counter({
  name: 'coordinator_reconciliation_events_replayed_total',
  help: 'Total on-chain events replayed by the reconciler',
  registers: [registry],
});

/**
 * Events skipped during replay/reconciliation, by chain and reason.
 *
 * `reason` values:
 *  - `already_applied`  — the event had already been recorded in the DB
 *  - `stale_sequence`   — the incoming block/ledger/slot is older than what was last recorded
 *  - `lower_priority`   — a live-path event already claimed this slot (same sequence, lower priority path)
 *  - `order_not_found`  — the referenced hashlock/orderId has no matching order in the DB
 *  - `preimage_mismatch`— the claimed preimage does not hash to the order's hashlock
 */
export const reconciliationEventsSkipped = new Counter({
  name: 'coordinator_reconciliation_events_skipped_total',
  help: 'Total on-chain events skipped during reconciliation, by chain and reason',
  labelNames: ['chain', 'reason'] as const,
  registers: [registry],
});

/**
 * Orders whose DB state disagrees with chain-history evidence.
 *
 * Emitted during the conflict-resolution pass when the chain reports an
 * event (e.g. OrderRefunded) but the DB already has a conflicting terminal
 * state (e.g. completed).  This counter is actionable: a non-zero rate
 * warrants manual review of the named order.
 *
 * `conflict_type` values:
 *  - `chain_ahead`   — chain says more progress than DB (normal catch-up scenario)
 *  - `db_ahead`      — DB has a later-stage state than chain evidence supports
 *  - `terminal_clash`— DB is terminal but chain shows a conflicting terminal event
 */
export const reconciliationConflicts = new Counter({
  name: 'coordinator_reconciliation_conflicts_total',
  help: 'Total order state conflicts detected during reconciliation, by chain and conflict type',
  labelNames: ['chain', 'conflict_type'] as const,
  registers: [registry],
});

/**
 * Block/ledger/slot gap detected at reconciliation startup vs. the last
 * recorded processed position, by chain.
 *
 * A large gap after a restart is expected (the coordinator was offline);
 * a large gap during steady-state operation indicates a stalled listener.
 */
export const reconciliationGapBlocks = new Gauge({
  name: 'coordinator_reconciliation_gap_blocks',
  help: 'Gap between last-processed and current chain tip at reconciliation start, by chain',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/**
 * Lookback window actually covered by the most recent reconciliation pass,
 * expressed in blocks/ledgers/slots, by chain.
 *
 * Allows operators to verify the reconciler is scanning a meaningful range
 * after a restart (e.g. if the gap was 50 000 blocks but the lookback window
 * is only 14 400, some events may have been permanently missed).
 */
export const reconciliationLookbackCoverage = new Gauge({
  name: 'coordinator_reconciliation_lookback_coverage_blocks',
  help: 'Number of blocks/ledgers/slots covered by the most recent reconciliation lookback window, by chain',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/**
 * Recovery events processed by restart-recovery path, by chain.
 *
 * Incremented once per on-chain event successfully applied during the
 * post-restart catch-up window (gap > normal lookback).  Distinct from
 * `reconciliation_events_replayed_total` which covers steady-state replay.
 */
export const reconciliationRestartRecoveryEvents = new Counter({
  name: 'coordinator_reconciliation_restart_recovery_events_total',
  help: 'Total events applied during post-restart gap recovery, by chain',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/**
 * Ambiguous order states detected: orders whose current DB status cannot be
 * deterministically confirmed against chain history (e.g. appears in two
 * different terminal states across listeners).  Requires manual operator action.
 */
export const reconciliationAmbiguousStates = new Counter({
  name: 'coordinator_reconciliation_ambiguous_states_total',
  help: 'Orders whose state could not be deterministically resolved during reconciliation, by chain',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/** Dispatch outcomes for live/replay/recovery event paths */
export const workflowDispatchDecisions = new Counter({
  name: 'coordinator_workflow_dispatch_decisions_total',
  help: 'Event dispatch decisions by path, mutation, and outcome',
  // Label order is alphabetical so Prometheus output matches the canonical
  // `{mutation, outcome, path}` rendering asserted in tests and dashboards.
  labelNames: ['mutation', 'outcome', 'path'] as const,
  registers: [registry],
});

/** Stale cleanup runs (success | failure) */
export const staleCleanupRuns = new Counter({
  name: 'coordinator_stale_cleanup_runs_total',
  help: 'Total stale order cleanup runs by result',
  labelNames: ['result'] as const,
  registers: [registry],
});

/** Orders archived (soft-deleted) by the stale cleanup service */
export const staleOrdersArchived = new Counter({
  name: 'coordinator_stale_orders_archived_total',
  help: 'Total stale announced orders archived by the cleanup service (no src lock within retention window)',
  registers: [registry],
});

/**
 * Orders skipped by stale cleanup because they already had an archived_at timestamp.
 *
 * Distinct from `staleOrdersArchived` — this counter captures re-runs landing
 * on already-archived rows, which are excluded by the candidate query.  In
 * normal operation this should always be zero; a non-zero value indicates
 * the candidate query is returning already-archived rows.
 */
export const staleCleanupAlreadyArchivedSkipped = new Counter({
  name: 'coordinator_stale_cleanup_already_archived_skipped_total',
  help: 'Stale cleanup passes that found orders already archived (indicates candidate query drift)',
  registers: [registry],
});

/** Unix timestamp of the last completed stale cleanup run */
export const staleCleanupLastRun = new Gauge({
  name: 'coordinator_stale_cleanup_last_run_timestamp_seconds',
  help: 'Unix timestamp of the most recent stale order cleanup run (archival of orphaned announced orders)',
  registers: [registry],
});

/**
 * Stale-order BACKLOG size, by direction.
 *
 * Set by the stale cleanup service at the start of every run to the number of
 * orphaned announced orders (no src lock within the retention window) that are
 * awaiting cleanup.  This is the primary backlog-growth signal: alert when it
 * climbs above the threshold below to learn that orphaned announcements are
 * outpacing cleanup — or that the cleanup job has stopped running.
 */
export const staleCleanupBacklog = new Gauge({
  name: 'coordinator_stale_cleanup_backlog',
  help: 'Stale announced orders awaiting cleanup by the stale cleanup service, by direction (backlog size)',
  labelNames: ['direction'] as const,
  registers: [registry],
});

/**
 * Stale orders REMAINING unarchived after the most recent cleanup run, by direction.
 *
 * Non-zero values mean the run hit its batch-size limit and left work for the
 * next pass.  A value that grows run over run means the arrival rate of
 * orphaned announcements exceeds the cleanup throughput — raise the batch size
 * or investigate why orders are being abandoned at the source.
 */
export const staleCleanupRemaining = new Gauge({
  name: 'coordinator_stale_cleanup_remaining',
  help: 'Stale orders left unarchived after the most recent cleanup run (candidates beyond the batch size), by direction',
  labelNames: ['direction'] as const,
  registers: [registry],
});

/**
 * Wall-clock duration of each stale cleanup run.
 *
 * Complements `maintenanceJobDuration{job="stale_cleanup"}` with a histogram
 * so operators can alert on p95 cleanup latency directly (e.g. `histogram_quantile(0.95, ...) > 30`)
 * without knowing the maintenance job name.
 */
export const staleCleanupRunDuration = new Histogram({
  name: 'coordinator_stale_cleanup_run_duration_seconds',
  help: 'Wall-clock seconds each stale order cleanup run took',
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
  registers: [registry],
});

/**
 * Age at which each stale order was archived, in seconds since announcement.
 *
 * Answers "how old is the junk we are cleaning up".  Orders archived near the
 * 30-day retention boundary mean the process is keeping up; a rising share of
 * very old orders means backlog has been accumulating unnoticed.
 */
export const staleOrdersArchivedAgeSeconds = new Histogram({
  name: 'coordinator_stale_orders_archived_age_seconds',
  help: 'Age in seconds at which stale announced orders were archived by the cleanup service',
  buckets: [86400, 259200, 604800, 1209600, 1814400, 2592000],
  registers: [registry],
});

/** Resolver participation per operation (bounded dimensions only) */
export const resolverLockActionsTotal = new Counter({
  name: 'coordinator_resolver_lock_actions_total',
  help: 'Total resolver lock actions by action type (no resolver identifier labels)',
  labelNames: ['action'] as const,
  registers: [registry],
});

/** Expiry scan runs (success | failure) */
export const expiryScanRuns = new Counter({
  name: 'coordinator_expiry_scan_runs_total',
  help: 'Total order expiry scan runs by result (success|failure)',
  labelNames: ['result'] as const,
  registers: [registry],
});

/** Orders transitioned to `expired` by the periodic expiry scan */
export const ordersExpiredTotal = new Counter({
  name: 'coordinator_orders_expired_total',
  help: 'Total orders marked expired by the periodic timelock scan',
  registers: [registry],
});

/**
 * Orders skipped by expireStaleOrders because they were already in the
 * `expired` state when the scan ran.
 *
 * Distinct from `ordersExpiredTotal` — this counter captures idempotent
 * no-op skips (already expired) rather than newly-expired transitions.
 * A high ratio of skipped:expired indicates the scan is running more
 * frequently than orders are being resolved or refunded after expiry.
 */
export const ordersExpiredSkippedTotal = new Counter({
  name: 'coordinator_orders_expired_skipped_total',
  help: 'Orders skipped by the expiry scan because they were already in the expired state',
  registers: [registry],
});

/**
 * Orders skipped by expireStaleOrders because they are in a terminal state
 * (completed / refunded / failed) that cannot be expired.
 *
 * Distinct from stale-cleanup, which operates on announced-only orders.
 * This counter represents timelock-scan candidates that were already settled,
 * and is expected to be zero in normal operation (the candidate query should
 * filter these out).  A non-zero count indicates a query correctness issue.
 */
export const ordersExpiredTerminalSkippedTotal = new Counter({
  name: 'coordinator_orders_expired_terminal_skipped_total',
  help: 'Orders skipped by the expiry scan because they are already in a terminal state',
  registers: [registry],
});

/** Unix timestamp of the last completed expiry scan */
export const expiryScanLastRun = new Gauge({
  name: 'coordinator_expiry_scan_last_run_timestamp_seconds',
  help: 'Unix timestamp of the most recent successful order expiry scan',
  registers: [registry],
});

/**
 * Orders currently in the `expired` state, by direction.
 *
 * These are orders whose timelock has elapsed and that are awaiting a refund
 * or failure transition.  Unlike the generic `order_current_state` gauge this
 * metric is purpose-built for the expiry alert below, so operators do not
 * have to know which label combination encodes the expired backlog.
 *
 * Published from the order-service phase snapshot on every transition into or
 * out of `expired`, so it stays in sync with `order_current_state` without
 * extra database queries.
 */
export const expiredOrdersBacklog = new Gauge({
  name: 'coordinator_expired_orders_backlog',
  help: 'Number of orders currently in the expired state (timelock elapsed, awaiting refund or failure), by direction',
  labelNames: ['direction'] as const,
  registers: [registry],
});

/**
 * Soroban event decode failures.
 *
 * Incremented whenever a Soroban contract event cannot be decoded —
 * either because `scValToNative` throws on malformed XDR, or because
 * the first topic is an unknown symbol not matching our HTLC events.
 * A non-zero rate here indicates a contract ABI drift or a bad RPC node.
 */
export const sorobanDecodeErrors = new Counter({
  name: 'coordinator_soroban_decode_errors_total',
  help: 'Total Soroban contract events that could not be decoded, by reason',
  labelNames: ['reason'] as const,
  registers: [registry],
});

/**
 * Soroban events skipped because their ledger sequence is earlier than the
 * last processed ledger (Guard 1 in the live poll loop).
 *
 * A non-zero rate during steady-state is a signal of node-level inconsistency
 * or an RPC endpoint that is returning events from different ledger windows
 * within the same response.  Unlike Ethereum, Stellar's BFT consensus means
 * these are always node-level anomalies rather than chain reorgs.
 */
export const sorobanOutOfOrderEventsTotal = new Counter({
  name: "coordinator_soroban_out_of_order_events_total",
  help: "Soroban events skipped because their ledger is behind the last processed ledger (node inconsistency, not a chain reorg)",
  labelNames: ["chain"] as const,
  registers: [registry],
});

// ── Soroban listener staleness metrics ───────────────────────────────────────
//
// These expose time-based health signals for the Soroban event listener.
// Block-count-based lag (listenerLagBlocks) measures distance from the chain
// tip; the metrics below measure wall-clock age so operators can detect a
// listener that is technically at the tip but has not seen any events in an
// abnormally long time (e.g. the contract is idle but the RPC is stale).

/**
 * Unix timestamp (seconds) of the last successful Soroban listener poll.
 * Should advance approximately every `pollIntervalMs` during normal operation.
 * A flat value while the process is running indicates a stalled poll loop.
 */
export const sorobanListenerLastPollTimestampSeconds = new Gauge({
  name: "coordinator_soroban_listener_last_poll_timestamp_seconds",
  help: "Unix timestamp of the last successful Soroban listener poll, by chain",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * Seconds elapsed since the last Soroban HTLC lifecycle event (created,
 * claimed, or refunded) was successfully decoded and dispatched.
 *
 * A value above the staleness threshold does NOT indicate a fault — contract
 * activity may simply be low.  Combine with `listenerLagBlocks` and
 * `sorobanListenerStalenessState` to distinguish idle-but-healthy from stale.
 */
export const sorobanListenerEventAgeSeconds = new Gauge({
  name: "coordinator_soroban_listener_event_age_seconds",
  help: "Seconds since the last Soroban HTLC lifecycle event was successfully dispatched",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * One-hot gauge classifying the Soroban listener's current staleness state.
 * Exactly one `state` label value equals 1 at any time; the others are 0.
 *
 * `state` values:
 *   connected  — poll loop is live and within normal lag thresholds
 *   degraded   — no successful poll or no HTLC event for > 2 minutes
 *   stale      — no successful poll or no HTLC event for > 5 minutes
 *   inactive   — listener has not started (contract not configured)
 *
 * Alert on `state="stale"` with a threshold of 1 to detect Soroban staleness
 * before users experience failed order processing.
 */
export const sorobanListenerStalenessState = new Gauge({
  name: "coordinator_soroban_listener_staleness_state",
  help: "1 when the named staleness state is active for the Soroban listener (connected|degraded|stale|inactive)",
  labelNames: ["chain", "state"] as const,
  registers: [registry],
});

// ── Cache verifier metrics ────────────────────────────────────────────────────

/**
 * Total cache verification runs by result.
 *
 * A "run" is one complete pass of the CacheVerifier comparing a sample of
 * cached coordinator order state against authoritative on-chain evidence.
 */
export const cacheVerifierRuns = new Counter({
  name: 'coordinator_cache_verifier_runs_total',
  help: 'Total cache verification runs by result (success|failure|skipped)',
  labelNames: ['result'] as const,
  registers: [registry],
});

/**
 * Total mismatch events detected by the cache verifier, by chain and mismatch type.
 *
 * A mismatch is any discrepancy where the coordinator's DB status for an order
 * does not agree with the status implied by the on-chain evidence (e.g. DB
 * says `announced` but chain has an `OrderCreated` event with that hashlock).
 */
export const cacheVerifierMismatches = new Counter({
  name: 'coordinator_cache_verifier_mismatches_total',
  help: 'Total cache/chain mismatches detected by the cache verifier, by chain and mismatch type',
  labelNames: ['chain', 'mismatch_type'] as const,
  registers: [registry],
});

/**
 * Number of orders sampled during the most recent cache verification run.
 *
 * Allows operators to confirm the verifier is actually checking a non-trivial
 * sample rather than trivially succeeding because no orders were inspected.
 */
export const cacheVerifierSampleSize = new Gauge({
  name: 'coordinator_cache_verifier_sample_size',
  help: 'Number of orders sampled in the most recent cache verification run',
  registers: [registry],
});

/**
 * Unix timestamp of the most recently completed cache verification run.
 */
export const cacheVerifierLastRun = new Gauge({
  name: 'coordinator_cache_verifier_last_run_timestamp_seconds',
  help: 'Unix timestamp of the most recent cache verification run',
  registers: [registry],
});

/**
 * Number of mismatches found in the most recent run.
 *
 * Exposed as a gauge (not a counter) so an alert can fire when this value is
 * > 0 after a fresh run, and auto-resolve when the cache re-synchronises.
 */
export const cacheVerifierLastRunMismatches = new Gauge({
  name: 'coordinator_cache_verifier_last_run_mismatches',
  help: 'Number of cache/chain mismatches found in the most recent verification run',
  registers: [registry],
});

/**
 * Set to 1 when SOLANA_HTLC_PROGRAM is a placeholder and the Solana
 * listener is disabled; 0 when a real program address is configured.
 *
 * Mirrors the `relayer_solana_placeholder_mode` gauge in the relayer so
 * both services expose the same observable signal.  An alert on this
 * gauge lets operators know Solana flows are inactive before they start
 * wondering why SOL→ETH swaps never complete.
 */
export const solanaPlaceholderMode = new Gauge({
  name: 'coordinator_solana_placeholder_mode',
  help: '1 when SOLANA_HTLC_PROGRAM is a placeholder and Solana flows are disabled, 0 when configured',
  registers: [registry],
});

// ── RPC budget metrics ─────────────────────────────────────────────────────────

/** RPC requests allowed by the budget tracker, by service/chain/kind/priority. */
export const rpcRequestsAllowed = new Counter({
  name: "coordinator_rpc_requests_allowed_total",
  help: "Total RPC requests allowed by the budget tracker",
  labelNames: ["service", "chain", "kind", "priority"] as const,
  registers: [registry]
});

/** RPC requests denied by the budget tracker, by service/chain/kind/priority/reason. */
export const rpcRequestsDenied = new Counter({
  name: "coordinator_rpc_requests_denied_total",
  help: "Total RPC requests denied by the budget tracker",
  labelNames: ["service", "chain", "kind", "priority", "reason"] as const,
  registers: [registry]
});

/** In-flight RPC requests per service and chain. */
export const rpcConcurrencyInFlight = new Gauge({
  name: "coordinator_rpc_concurrency_in_flight",
  help: "Number of in-flight RPC requests per service and chain",
  labelNames: ["service", "chain"] as const,
  registers: [registry]
});
// ── Solana RPC backpressure & rate-limit recovery metrics (#1047) ─────────────

/**
 * Solana RPC rate-limit (HTTP 429) responses observed by the listener and
 * reconciler, by chain, endpoint, and outcome.
 *
 * `endpoint` is a bounded logical name for the RPC call (e.g. `signatures`,
 * `account`, `slot`) — never a full URL or API key.
 * `outcome` values:
 *   - `retry`      — the request will be retried after a bounded backoff
 *   - `exhausted`  — retries were exhausted and the call failed
 *   - `cancelled`  — a pending retry was aborted by shutdown/cancellation
 *
 * A sustained `retry` rate indicates provider quota pressure; a rising
 * `exhausted` rate means the bounded retry policy is no longer absorbing it.
 */
export const solanaRpcRateLimitResponses = new Counter({
  name: 'coordinator_solana_rpc_rate_limit_responses_total',
  help: 'Solana RPC 429 rate-limit responses by chain, endpoint, and outcome (retry|exhausted|cancelled)',
  labelNames: ['chain', 'endpoint', 'outcome'] as const,
  registers: [registry],
});

/**
 * Replay lag observed by the Solana listener/reconciler, in slots, by chain.
 *
 * Set whenever a replay or reconciliation pass computes the distance between
 * the last durable checkpoint and the observed chain tip.  A flat value while
 * the chain advances (or a value that grows across passes) indicates the
 * listener is being held back — e.g. by provider rate limiting.
 */
export const solanaReplayLagSlots = new Gauge({
  name: 'coordinator_solana_replay_lag_slots',
  help: 'Replay lag in slots between the last durable checkpoint and the observed chain tip, by chain',
  labelNames: ['chain'] as const,
  registers: [registry],
});

/**
 * Record a Solana RPC rate-limit (429) response.
 *
 * @param chain    chain label (e.g. `solana`)
 * @param endpoint bounded logical endpoint name (e.g. `signatures`, `account`)
 * @param outcome  `retry` | `exhausted` | `cancelled`
 */
export function recordSolanaRpcRateLimit(
  chain: string,
  endpoint: string,
  outcome: 'retry' | 'exhausted' | 'cancelled',
): void {
  solanaRpcRateLimitResponses.inc({ chain, endpoint, outcome });
}

/**
 * Record the current Solana replay lag in slots.
 *
 * @param chain chain label (e.g. `solana`)
 * @param slots non-negative lag in slots; negative values are clamped to 0
 */
export function recordSolanaReplayLag(chain: string, slots: number): void {
  if (!Number.isFinite(slots)) return;
  solanaReplayLagSlots.set({ chain }, Math.max(slots, 0));
}

// ── Maintenance scheduler metrics ─────────────────────────────────────────────

/**
 * Total maintenance job executions by job name and result.
 *
 * `job` label values correspond to the names registered with
 * `MaintenanceScheduler.register()` — e.g. `expiry_scan`, `stale_cleanup`,
 * `archival_policy`.
 *
 * `result` is `success` or `failure`.
 *
 * Use this to alert when a job's failure rate rises above a threshold, or
 * when a job stops running altogether (counter stops incrementing).
 */
export const maintenanceRunsTotal = new Counter({
  name: 'coordinator_maintenance_runs_total',
  help: 'Total maintenance job executions by job name and result',
  labelNames: ['job', 'result'] as const,
  registers: [registry],
});

/**
 * Wall-clock seconds each maintenance job took per execution.
 *
 * Useful for spotting regressions where a cleanup job is suddenly taking
 * much longer than normal — often a sign of table-scan performance
 * degradation as the orders table grows.
 */
export const maintenanceJobDuration = new Histogram({
  name: 'coordinator_maintenance_job_duration_seconds',
  help: 'Wall-clock seconds each maintenance job execution took',
  labelNames: ['job'] as const,
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
  registers: [registry],
});

/**
 * Unix timestamp (seconds) of the last successful completion of each
 * maintenance job.
 *
 * Alert rule: `time() - coordinator_maintenance_last_run_timestamp_seconds{job="expiry_scan"} > 2 * cadence`
 * fires when the job has not run within twice its configured cadence.
 */
export const maintenanceLastRun = new Gauge({
  name: 'coordinator_maintenance_last_run_timestamp_seconds',
  help: 'Unix timestamp of the last successful maintenance job run, by job name',
  labelNames: ['job'] as const,
  registers: [registry],
});

/**
 * Total maintenance job invocations that were skipped because the previous
 * run of the same job was still in flight at tick time.
 *
 * A non-zero rate is normal under transient load spikes.  A sustained high
 * rate means the job's cadence is shorter than its execution time — the
 * cadence multiplier should be increased or the job should be made faster.
 */
export const maintenanceSkippedTotal = new Counter({
  name: 'coordinator_maintenance_skipped_total',
  help: 'Maintenance job tick invocations skipped because the previous run was still in flight',
  labelNames: ['job'] as const,
  registers: [registry],
});

/** All maintenance scheduler metrics in one object — useful for test assertions. */
export const maintenanceMetrics = {
  runsTotal: maintenanceRunsTotal,
  jobDuration: maintenanceJobDuration,
  lastRun: maintenanceLastRun,
  skippedTotal: maintenanceSkippedTotal,
} as const;

/** All stale cleanup metrics in one object — useful for test assertions. */
export const staleCleanupMetrics = {
  runsTotal: staleCleanupRuns,
  ordersArchived: staleOrdersArchived,
  alreadyArchivedSkipped: staleCleanupAlreadyArchivedSkipped,
  backlog: staleCleanupBacklog,
  remaining: staleCleanupRemaining,
  runDuration: staleCleanupRunDuration,
  archivedAgeSeconds: staleOrdersArchivedAgeSeconds,
  lastRun: staleCleanupLastRun,
} as const;

// ── Event-state transition metrics ────────────────────────────────────────────

/**
 * Total transition events appended to the order_events durable audit trail.
 *
 * `event_type` corresponds to the values written by OrdersRepository, e.g.
 * `src_lock.transitioned`, `src_lock.no_op`, `secret_revealed.transitioned`.
 * A sustained no_op rate for a given event_type signals replay storms or a
 * misconfigured listener delivering stale events.
 */
export const orderTransitionEventsTotal = new Counter({
  name: 'coordinator_order_transition_events_total',
  help: 'Total transition events appended to the order_events table, by event_type',
  labelNames: ['event_type'] as const,
  registers: [registry],
});

// ── Secret recovery metrics ───────────────────────────────────────────────────

/**
 * Total secret recovery attempts, classified by outcome.
 *
 * `outcome` values: `recovered`, `already_known`, `invalid_preimage`,
 * `state_conflict`, `error`.
 *
 * Use this to track the health of the recovery engine over time and alert
 * when `invalid_preimage` or `error` rates rise unexpectedly.
 */
export const secretRecoveryOutcomeTotal = new Counter({
  name: 'coordinator_secret_recovery_outcome_total',
  help: 'Total secret recovery attempts classified by outcome',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

// ── Phase distribution & chain progression metrics ────────────────────────────
//
// These metrics give operators a real-time picture of WHERE orders are in the
// settlement pipeline and HOW LONG they have been there. Together they surface
// two classes of anomaly:
//
//   1. BACKLOG — a state accumulates far more orders than normal, indicating
//      a downstream leg is stalled (e.g. resolver not locking destination).
//
//   2. DWELL-TIME SPIKE — the p90/p95 time spent in a phase rises above its
//      historical norm, indicating a chain/RPC slowdown before the anomaly
//      becomes a stuck-order incident.
//
// The `direction` label is carried on all metrics so operators can isolate
// which bridge leg is affected (e.g. eth_to_xlm vs xlm_to_eth).

/**
 * Number of active (non-terminal) orders currently stuck in each phase.
 *
 * A phase accumulates orders when the downstream leg is stalled (e.g. resolvers
 * not locking the destination).  A growing count here, isolated by direction
 * and phase, is the earliest signal that a leg is wedged before individual
 * orders start tripping SLAs.
 */
export const orderPhaseBacklogCount = new Gauge({
  name: 'coordinator_order_phase_backlog',
  help: 'Number of active (non-terminal) orders currently in each phase, by direction',
  labelNames: ['direction', 'phase'] as const,
  registers: [registry],
});

/**
 * Age (seconds) of the longest-stuck order in each phase.
 *
 * Complements `orderPhaseBacklogCount` by measuring *severity* rather than
 * *volume*: a single order wedged for hours is more actionable than a burst of
 * short-lived ones.
 */
export const orderPhaseMaxStuckAgeSeconds = new Gauge({
  name: 'coordinator_order_phase_max_stuck_age_seconds',
  help: 'Age in seconds of the longest-stuck active order in each phase, by direction',
  labelNames: ['direction', 'phase'] as const,
  registers: [registry],
});

/**
 * Proportion of active (non-terminal) orders currently in each phase.
 *
 * Expressed as a ratio (0–1) rather than a raw count so dashboards can
 * render a normalised phase-distribution bar chart that is meaningful
 * regardless of total order volume.
 *
 * Updated synchronously on every successful state transition in OrderService
 * alongside `coordinator_order_current_state`.
 */
export const orderPhaseRatio = new Gauge({
  name: 'coordinator_order_phase_ratio',
  help: 'Fraction of active (non-terminal) orders currently in each phase, by direction (0–1)',
  labelNames: ['direction', 'phase'] as const,
});

// ── Reconciliation replay / recovery metrics ─────────────────────────────────
// These metrics expose the internals of the formal replay pipeline so operators
// can detect silent event loss, cursor staleness, and forced re-syncs without
// reconstructing event streams manually.

/**
 * Current replay window size (in blocks / ledgers / slots) per chain.
 * Set on every reconciler run.  A value of 0 means the chain is up to date.
 * A persistently large value indicates the HWM is not advancing (RPC outage
 * or events are not being found in the window).
 */
export const reconciliationWindowSize = new Gauge({
  name: "coordinator_reconciliation_window_size",
  help: "Current replay scan window size in chain-native units (blocks/ledgers/slots) per chain",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * Time spent waiting in each non-terminal phase before the NEXT transition.
 *
 * Complements `coordinator_order_state_duration_seconds` (which records
 * wall-clock seconds in the previous state on exit) with a tighter set of
 * buckets calibrated to each phase's expected SLA:
 *
 *   announced       → should progress in < 60 s once user locks on-chain
 *   src_locked      → resolver should lock destination within 60–300 s
 *   dst_locked      → secret should appear within 60–300 s
 *   secret_revealed → completion/refund typically confirmed within 120 s
 *   expired         → refund window is typically 1–24 h
 *
 * A high p90 in any bucket is an early-warning signal worth alerting on.
 */
export const orderPhaseDwellSeconds = new Histogram({
  name: 'coordinator_order_phase_dwell_seconds',
  help: 'Seconds an order spent in each non-terminal phase before the next transition, by direction and phase',
  labelNames: ['direction', 'phase'] as const,
  // Buckets cover 5 s → 2 h, with fine resolution in the 30 s–15 min window
  // where most healthy swaps complete, and coarse resolution beyond that.
  buckets: [5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200],
});

/**
 * Cursor lag per chain: the distance between the cursor HWM and the current
 * chain tip in chain-native units.  Identical to `reconciliationWindowSize`
 * today but kept as a separate metric so dashboards can alert on lag vs window
 * independently once they diverge (e.g. when partial-page replays are added).
 */
export const reconciliationCursorLag = new Gauge({
  name: "coordinator_reconciliation_cursor_lag",
  help: "Distance between the reconciler cursor HWM and the current chain tip",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * Per-phase-transition wall-clock latency.
 *
 * Records the time between consecutive phase milestones:
 *   announced       → src_locked   (user on-chain lock latency)
 *   src_locked      → dst_locked   (resolver response latency)
 *   dst_locked      → secret_revealed (settlement latency)
 *   secret_revealed → completed    (finality latency)
 *
 * Label `transition` uses the form `<from>_to_<to>` for readability in
 * Grafana legend entries.
 */
export const orderPhaseTransitionSeconds = new Histogram({
  name: 'coordinator_order_phase_transition_seconds',
  help: 'Wall-clock seconds between consecutive phase milestones (e.g. src_locked→dst_locked), by direction',
  labelNames: ['direction', 'transition'] as const,
  buckets: [5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200],
});

/**
 * Cumulative count of times the configured lookback window was exceeded,
 * forcing the reconciler to fall back to `tip - lookback` as the start block.
 * A non-zero rate means events before the fallback point may have been missed.
 * Operators should investigate whether a manual historical re-scan is required.
 */
export const reconciliationGapExceedances = new Counter({
  name: "coordinator_reconciliation_gap_exceedances_total",
  help: "Total times the reconciler cursor gap exceeded the configured lookback window",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * Cumulative count of forced historical re-sync decisions: gaps that exceeded
 * 3× the lookback window, requiring operator action to ensure no events were
 * permanently missed.
 */
export const reconciliationForcedResyncs = new Counter({
  name: "coordinator_reconciliation_forced_resyncs_total",
  help: "Total forced historical re-sync decisions (gap > 3× lookback window)",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * End-to-end swap completion time from announcement to terminal state.
 *
 * Observed once when an order reaches `completed` or `refunded`. The
 * `outcome` label distinguishes successful settlements from refunds so
 * a rising refund-path p90 can be alerted separately from settled swaps.
 *
 * NOTE: This wires the `coordinator_swap_duration_seconds` histogram
 * (declared above near line 238) via the `recordSwapCompletion` helper.
 * Do not declare a second histogram here — use that one.
 */

/**
 * Helper called by OrderService.markStatus when an order reaches a
 * terminal state. Records swap duration and clears the phase gauges.
 *
 * @param direction  order direction label (eth_to_xlm, etc.)
 * @param outcome    'completed' | 'refunded' | 'failed'
 * @param createdAtSeconds  order.createdAt (unix seconds)
 */
export function recordSwapCompletion(
  direction: string,
  outcome: 'completed' | 'refunded' | 'failed',
  createdAtSeconds: number,
): void {
  const durationSeconds = Math.max(Date.now() / 1000 - createdAtSeconds, 0);
  swapDuration.observe({ direction, outcome }, durationSeconds);
}

/**
 * Helper called on every non-terminal phase exit to record fine-grained
 * per-phase dwell time and per-transition latency metrics.
 *
 * @param direction        order direction label
 * @param fromPhase        the phase the order is leaving
 * @param toPhase          the phase the order is entering
 * @param enteredAtSeconds unix seconds when the order entered `fromPhase`
 *                         (use order.updatedAt as the best available proxy)
 */
export function recordPhaseDwell(
  direction: string,
  fromPhase: string,
  toPhase: string,
  enteredAtSeconds: number,
): void {
  const dwell = Math.max(Date.now() / 1000 - enteredAtSeconds, 0);

  // Phase dwell histogram (one observation per phase exit)
  orderPhaseDwellSeconds.observe({ direction, phase: fromPhase }, dwell);

  // Named transition latency (e.g. 'announced_to_src_locked')
  const TERMINAL = new Set(['completed', 'refunded', 'failed', 'expired']);
  if (!TERMINAL.has(toPhase)) {
    const transition = `${fromPhase}_to_${toPhase}`;
    orderPhaseTransitionSeconds.observe({ direction, transition }, dwell);
  }
}

/**
 * Recalculate and publish phase ratio gauges.
 *
 * Called after any state transition so the distribution is always up-to-date.
 * `stateCounts` should be a snapshot of `coordinator_order_current_state`
 * keyed by phase name.
 *
 * This helper is intentionally kept pure (no DB access) so it can be called
 * cheaply on the hot path.
 */
export function refreshPhaseRatios(
  direction: string,
  stateCounts: Record<string, number>,
): void {
  const NON_TERMINAL = ['announced', 'src_locked', 'dst_locked', 'secret_revealed', 'expired'];
  const total = NON_TERMINAL.reduce((sum, p) => sum + (stateCounts[p] ?? 0), 0);
  for (const phase of NON_TERMINAL) {
    const count = stateCounts[phase] ?? 0;
    orderPhaseRatio.set({ direction, phase }, total > 0 ? count / total : 0);
  }
}

/** Phase-distribution metrics bundle — for test assertions. */
export const phaseDistributionMetrics = {
  phaseRatio: orderPhaseRatio,
  phaseDwell: orderPhaseDwellSeconds,
  phaseTransition: orderPhaseTransitionSeconds,
  phaseBacklog: orderPhaseBacklogCount,
  phaseMaxStuckAge: orderPhaseMaxStuckAgeSeconds,
} as const;

/**
 * Per-chain errors during a reconciler run.  Incremented when a single
 * chain's RPC call fails and that chain is skipped for the run.  A non-zero
 * rate for a chain means its cursor is not advancing and the window is growing.
 */
export const reconciliationChainErrors = new Counter({
  name: "coordinator_reconciliation_chain_errors_total",
  help: "Total per-chain errors that caused a chain to be skipped in a reconciler run",
  labelNames: ["chain"] as const,
  registers: [registry],
});

/**
 * Total events skipped by the per-run deduplication set.  A non-zero count is
 * expected (overlapping windows are intentional); a very high count relative to
 * `eventsReplayed` may indicate the cursor is not advancing.
 */
export const reconciliationDuplicatesSkipped = new Counter({
  name: "coordinator_reconciliation_duplicates_skipped_total",
  help: "Total on-chain events skipped by the per-run deduplication filter",
  registers: [registry],
});

// ── SSE stream backpressure metrics ──────────────────────────────────────────

/** Open SSE streams held by this instance (local subscribers only). */
export const sseActiveStreams = new Gauge({
  name: "coordinator_sse_active_streams",
  help: "Number of SSE subscribers currently connected to this instance",
  registers: [registry],
});

/**
 * Frames the socket refused (write returned false because it is above its
 * high-water mark). A sustained rate means at least one client is not keeping up.
 */
export const sseBackpressureEvents = new Counter({
  name: "coordinator_sse_backpressure_events_total",
  help: "SSE writes refused by the socket because the subscriber is not draining",
  registers: [registry],
});

/**
 * Subscribers disconnected because they stayed backpressured past the queue
 * limit. The client is expected to reconnect with Last-Event-ID and resync.
 */
export const sseSlowClientEvictions = new Counter({
  name: "coordinator_sse_slow_client_evictions_total",
  help: "SSE subscribers closed for exceeding the per-subscriber queue limit",
  registers: [registry],
});
