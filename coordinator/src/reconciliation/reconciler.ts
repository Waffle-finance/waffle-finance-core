/**
 * Reconciler — formal replay/recovery pipeline for the WaffleFinance coordinator.
 *
 * ## Architecture
 *
 * The reconciler runs on a configurable interval and on startup.  Each run
 * executes a deterministic, provable re-sync of on-chain state against the
 * coordinator's DB across all three chains.
 *
 * ### Key invariants
 *
 * 1. **No silent event loss** — every run starts from the cursor HWM seeded
 *    from the DB, not a fixed constant.  Events in the scan window are
 *    processed even after a restart.
 *
 * 2. **No silent mis-interpretation** — duplicate and reordered events are
 *    identified by `EventSeenSet` and skipped before any DB write.
 *
 * 3. **No silent gap exceedance** — when the cursor gap exceeds the lookback
 *    window, the reconciler emits a structured warning log, a Prometheus metric
 *    increment, and falls back deterministically to `tip - lookback`.
 *
 * 4. **Idempotent recovery** — every OrderService write (recordSrcLock,
 *    recordSecret, markStatus) is idempotent: re-running the reconciler after
 *    a crash leaves the DB in the same state as a single successful run.
 *
 * 5. **Operator observability** — every decision (window size, gap severity,
 *    conflict type, resync) is emitted as a metric and a structured log entry.
 *
 * ### Per-chain cursors
 *
 * Each chain has its own `LedgerCursor` seeded at startup from the DB.  The
 * HWM advances to the highest block/ledger/slot processed in each run so
 * subsequent runs start from where the previous one left off.
 *
 * ### Startup recovery
 *
 * On the first `run()` call (or after a process restart), `initCursors()`
 * queries the DB for the highest known block per chain and seeds each cursor.
 * This ensures the very first run covers the full missed window without any
 * manual operator action.
 *
 * ### Partial RPC failure
 *
 * If a single chain's RPC fails, that chain is skipped for this run (the
 * cursor does not advance) and an error metric is incremented.  The other
 * chains are not affected.  On the next run the cursor for the failed chain
 * will reassess the gap from the same HWM and retry.
 */

import { randomUUID } from "node:crypto";
import {
  createPublicClient,
  http,
  parseAbiItem,
  type PublicClient,
  type Log,
} from "viem";
import { sepolia, mainnet } from "viem/chains";
import { rpc, xdr } from "@stellar/stellar-sdk";
import { Connection, PublicKey } from "@solana/web3.js";
import type { Logger } from "pino";
import type { CoordinatorConfig } from "../config.js";
import type { OrderService } from "../services/order-service.js";
import type { Chain } from "../persistence/orders-repo.js";
import { runWithContext, setOrderId } from "../request-context.js";
import {
  reconciliationRuns,
  reconciliationErrors,
  reconciliationLastRun,
  reconciliationLastSuccessTimestamp,
  reconciliationEventsReplayed,
  reconciliationEventsSkipped,
  reconciliationConflicts,
  reconciliationGapBlocks,
  reconciliationLookbackCoverage,
  reconciliationRestartRecoveryEvents,
  reconciliationChainErrors,
  reconciliationDuplicatesSkipped,
  sorobanDecodeErrors,
  workflowDispatchDecisions,
  reconciliationRateLimitResponses,
  reconciliationReplayLag,
} from "../metrics.js";
import { classifyError, recordError, ErrorCode } from "../errors.js";
import { isTerminal } from "../state-machine/order-machine.js";
import { validatePreimage } from "./secret-reconciler.js";
import {
  decodeHtlcEvent,
  isMalformedEvent,
} from "../soroban-events.js";
import { decideDispatch } from "../services/workflow-priority-policy.js";

const ORDER_CREATED = parseAbiItem(
  "event OrderCreated(uint256 indexed orderId, address indexed sender, address indexed beneficiary, address token, uint256 amount, uint256 safetyDeposit, bytes32 hashlock, uint64 timelock)"
);
const ORDER_CLAIMED = parseAbiItem(
  "event OrderClaimed(uint256 indexed orderId, address indexed claimer, bytes32 preimage, uint256 amount, uint256 safetyDeposit)"
);
const ORDER_REFUNDED = parseAbiItem(
  "event OrderRefunded(uint256 indexed orderId, address indexed caller, uint256 amount, uint256 safetyDeposit)"
);

interface SorobanRpcEvent {
  ledger: number;
  txHash: string;
  topic?: xdr.ScVal[];
  value: xdr.ScVal;
}

import {
  LedgerCursor,
  computeIncrementalScanStart,
  ETH_LOOKBACK_BLOCKS,
  SOROBAN_LOOKBACK_LEDGERS,
  SOLANA_LOOKBACK_SLOTS,
  isEventBehindOrderCursor,
} from "./ledger-cursor.js";
import {
  EventSeenSet,
  ethEventKey,
  sorobanEventKey,
  solanaEventKey,
  semanticKey,
} from "./event-identity.js";
import {
  ReplayPolicy,
  buildReplayDecision,
} from "./replay-policy.js";
import {
  buildRecoveryReport,
  formatRecoveryReport,
  type ChainRecoveryInput,
  type RecoveryReport,
} from "./recovery-summary.js";

// ─── Status types ─────────────────────────────────────────────────────────────

export interface ReconciliationStatus {
  lastRunAt: number | null;
  lastRunOk: boolean | null;
  eventsReplayed: number;
  /** Populated after the first successful run. */
  cursors?: {
    ethereum: number;
    soroban: number;
    solana: number;
  };
  /** Populated after the first successful run — per-chain recovery replay. */
  recovery?: RecoveryReport | null;
}

/**
 * Structured error recorded when a numeric field (block number, timelock, etc.)
 * exceeds the safe JS integer range and cannot be safely converted.
 */
export interface ReconciliationNumericError {
  code: "UNSAFE_INTEGER";
  chain: "ethereum" | "stellar" | "solana";
  field: string;
  rawValue: unknown;
  context: string;
}

/**
 * Convert a bigint or number to a JS safe integer.
 *
 * Returns `null` and emits a structured error when the value is outside the
 * `Number.MAX_SAFE_INTEGER` range, preventing silent precision loss that would
 * corrupt block-cursor or timelock comparisons.
 */
function safeToNumber(
  value: bigint | number | undefined | null,
  field: string,
  context: string,
  chain: "ethereum" | "stellar" | "solana",
  onError: (err: ReconciliationNumericError) => void
): number | null {
  if (value == null) return null;
  const n = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isFinite(n) || !Number.isSafeInteger(n)) {
    onError({
      code: "UNSAFE_INTEGER",
      chain,
      field,
      rawValue: value,
      context,
    });
    return null;
  }
  return n;
}

/**
 * Per-chain, per-run record of events that could not be applied.
 *
 * `lowestFailedBlock` is the earliest block holding an unapplied event. The
 * chain cursor must not move to or past that block, so the next run re-scans
 * it. `windowStart` is the block the scan began at; it is used when a failing
 * log has no usable block number.
 */
export interface ReplayFailureTracker {
  windowStart: number;
  lowestFailedBlock: number | null;
}

export class Reconciler {
  private readonly log: Logger;
  private readonly ethClient: PublicClient;
  private readonly sorobanServer: rpc.Server;
  private readonly solanaConn: Connection;

  // Per-chain cursors — seeded from DB on first run via initCursors().
  private ethCursor: LedgerCursor | null = null;
  private sorobanCursor: LedgerCursor | null = null;
  private sorobanRpcCursor: string | undefined = undefined; // Soroban's opaque page cursor
  private solanaCursor: LedgerCursor | null = null;

  // Per-run deduplication set.  Cleared at the start of each run.
  private readonly seenSet = new EventSeenSet();

  // Replay policy accumulator.  Reset at the start of each run.
  private readonly policy = new ReplayPolicy();

  // Whether cursors have been initialised from the DB.
  private cursorsReady = false;

  // Solana RPC backpressure state.  A rate-limited Solana run must not advance
  // the durable cursor and must not burst requests; retries are bounded and
  // honour provider retry-after guidance.
  private solanaRateLimited = false;
  private solanaRetryAfterMs: number | null = null;
  private solanaRateLimitCount = 0;
  private solanaCancelRequested = false;
  private solanaPendingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private solanaPendingRetryReject: ((err: Error) => void) | null = null;
  private solanaLastDurableSlot = 0;
  private solanaReplayLagSlots = 0;
=======

  private status: ReconciliationStatus = {
    lastRunAt: null,
    lastRunOk: null,
    eventsReplayed: 0,
    recovery: null,
  };

  constructor(
    private readonly cfg: CoordinatorConfig,
    private readonly orders: OrderService,
    log: Logger,
  ) {
    this.log = log.child({ component: "Reconciler" });
    this.ethClient = createPublicClient({
      chain: cfg.ethereum.chainId === 1 ? mainnet : sepolia,
      transport: http(cfg.ethereum.rpcUrl),
    });
    this.sorobanServer = new rpc.Server(cfg.soroban.rpcUrl, {
      allowHttp: cfg.soroban.rpcUrl.startsWith("http://"),
    });
    this.solanaConn = new Connection(cfg.solana.rpcUrl, cfg.solana.commitment);
  }

  // ─── Cursor initialisation ────────────────────────────────────────────────

  /**
   * Seed per-chain cursors from the DB on the first `run()` call.
   * Ensures the very first reconciliation run covers the full offline gap
   * without any manual operator action.
   */
  private async initCursors(): Promise<void> {
    const [ethHwm, sorobanHwm, solanaHwm] = await Promise.all([
      this.orders.getChainCursor("ethereum"),
      this.orders.getChainCursor("stellar"),
      this.orders.getChainCursor("solana"),
    ]);
    this.ethCursor = new LedgerCursor(ethHwm, ETH_LOOKBACK_BLOCKS);
    this.sorobanCursor = new LedgerCursor(sorobanHwm, SOROBAN_LOOKBACK_LEDGERS);
    this.solanaCursor = new LedgerCursor(solanaHwm, SOLANA_LOOKBACK_SLOTS);
    this.cursorsReady = true;
    this.log.info(
      { ethHwm, sorobanHwm, solanaHwm },
      "reconciler: cursors initialised from DB",
    );
  }

  /**
   * #734: record an event's idempotence key in the durable ledger.
   *
   * `seenSet.checkAndMark` is a per-run fast path only — it is cleared at the
   * start of every run and lost entirely on restart, so a replayed window used
   * to re-derive and re-apply every event it contained.  This claims the same
   * key in the `processed_events` table, whose PRIMARY KEY is the actual
   * uniqueness guarantee and does survive a restart.
   *
   * Returns true when this call inserted the key and false when a prior run
   * already recorded it. Soroban replay still uses this as a pre-write dedup
   * guard. Ethereum and Solana record the key after reconciling order state
   * (Ethereum via `markEventProcessed`), so a failed persistence attempt
   * remains eligible for a later replay.
   */
  private async claimEvent(
    key: string,
    chain: "ethereum" | "soroban" | "solana",
    eventType: "OrderCreated" | "OrderClaimed" | "OrderRefunded"
  ): Promise<boolean> {
    const claimed = await this.orders.claimEvent({ eventKey: key, chain, eventType });
    if (!claimed) {
      reconciliationDuplicatesSkipped.inc();
      this.log.debug({ key, chain, eventType }, "reconciler: event already processed in a previous run — skipping");
    }
    return claimed;
  }

  /**
   * Read-only duplicate check used before applying an Ethereum event.
   *
   * ETH replay claims an event only after its order mutation is durable (see
   * `markEventProcessed`). A key that was never claimed, because the run
   * crashed or the apply failed, therefore stays eligible for replay.
   */
  private async isEventProcessed(key: string): Promise<boolean> {
    if (!(await this.orders.hasProcessedEvent(key))) return false;
    reconciliationDuplicatesSkipped.inc();
    this.log.debug({ key }, "reconciler: event already processed in a previous run — skipping");
    return true;
  }

  /**
   * Record an event as processed. Called only after its order mutation has
   * committed, or after a deliberate skip such as a terminal conflict. If the
   * process dies before this call, the event is replayed on the next run and
   * the order's own decision logic makes the replay a no-op.
   */
  private async markEventProcessed(
    key: string,
    chain: "ethereum" | "soroban" | "solana",
    eventType: "OrderCreated" | "OrderClaimed" | "OrderRefunded"
  ): Promise<void> {
    await this.orders.claimEvent({ eventKey: key, chain, eventType });
  }

  /**
   * Record a per-event apply failure so the chain cursor is held below it.
   * Events that fail are not claimed, so the next run re-scans them.
   */
  private trackReplayFailure(failures: ReplayFailureTracker, log: Log): void {
    const block = safeToNumber(
      log.blockNumber ?? 0n,
      "blockNumber",
      "ETH replay failure",
      "ethereum",
      () => {}
    );
    const failedAt = block ?? failures.windowStart;
    if (failures.lowestFailedBlock === null || failedAt < failures.lowestFailedBlock) {
      failures.lowestFailedBlock = failedAt;
    }
    reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "replay_failed" });
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  getStatus(): ReconciliationStatus {
    return { ...this.status };
  }

  /**
   * Expose the current Solana rate-limit condition so operators and tests can
   * observe backpressure without scraping logs.
   */
  getSolanaRateLimitState(): {
    rateLimited: boolean;
    retryAfterMs: number | null;
    rateLimitCount: number;
    lastDurableSlot: number;
    replayLagSlots: number;
  } {
    return {
      rateLimited: this.solanaRateLimited,
      retryAfterMs: this.solanaRetryAfterMs,
      rateLimitCount: this.solanaRateLimitCount,
      lastDurableSlot: this.solanaLastDurableSlot,
      replayLagSlots: this.solanaReplayLagSlots,
    };
  }

  /**
   * Request cancellation of any pending Solana retry.  Pending retry timers
   * are cleared immediately and the in-flight retry rejects with a
   * cancellation error so the run unwinds without advancing the cursor.
   */
  cancelSolanaRetries(): void {
    this.solanaCancelRequested = true;
    if (this.solanaPendingRetryTimer !== null) {
      clearTimeout(this.solanaPendingRetryTimer);
      this.solanaPendingRetryTimer = null;
    }
    const reject = this.solanaPendingRetryReject;
    this.solanaPendingRetryReject = null;
    if (reject) {
      reject(new Error("solana retry cancelled"));
    }
  }

  /** Reset cancellation so a subsequent run can retry normally. */
  resetSolanaCancellation(): void {
    this.solanaCancelRequested = false;
  }

  /**
   * Detect a Solana RPC rate-limit (HTTP 429) response and extract any
   * provider retry-after guidance in milliseconds.
   */
  private parseSolanaRateLimit(err: unknown): { rateLimited: boolean; retryAfterMs: number | null } {
    if (!err || typeof err !== "object") return { rateLimited: false, retryAfterMs: null };
    const e = err as any;
    const status = e.status ?? e.statusCode ?? e.response?.status ?? e.httpStatus;
    const message = typeof e.message === "string" ? e.message : "";
    const rateLimited =
      status === 429 ||
      /429/.test(message) ||
      /too many requests/i.test(message) ||
      /rate.?limit/i.test(message);
    if (!rateLimited) return { rateLimited: false, retryAfterMs: null };

    let retryAfterMs: number | null = null;
    const headers = e.headers ?? e.response?.headers;
    const rawHeader =
      typeof headers?.get === "function"
        ? headers.get("retry-after") ?? headers.get("Retry-After")
        : headers?.["retry-after"] ?? headers?.["Retry-After"];
    const rawBody = e.retryAfter ?? e.retry_after ?? e.response?.data?.retryAfter;
    const raw = rawHeader ?? rawBody;
    if (raw !== undefined && raw !== null) {
      const asNumber = Number(raw);
      if (Number.isFinite(asNumber) && asNumber >= 0) {
        // Numeric retry-after is expressed in seconds.
        retryAfterMs = asNumber * 1000;
      } else {
        const parsed = Date.parse(String(raw));
        if (Number.isFinite(parsed)) {
          retryAfterMs = Math.max(0, parsed - Date.now());
        }
      }
    }
    return { rateLimited: true, retryAfterMs };
  }

  /**
   * Bounded backoff for Solana rate-limit retries.  Honours provider
   * retry-after guidance when present, otherwise uses exponential backoff,
   * always clamped to a hard ceiling so a temporary quota response cannot
   * turn into an unbounded request burst or an unbounded wait.
   */
  private computeSolanaBackoffMs(attempt: number, retryAfterMs: number | null): number {
    const base = 250;
    const maxBackoff = 5_000;
    const exponential = Math.min(maxBackoff, base * 2 ** Math.max(0, attempt - 1));
    if (retryAfterMs !== null && Number.isFinite(retryAfterMs)) {
      return Math.min(maxBackoff, Math.max(0, retryAfterMs));
    }
    return exponential;
  }

  /**
   * Sleep for the given delay, aborting immediately if cancellation has been
   * requested.  Used between bounded Solana rate-limit retries.
   */
  private waitForSolanaRetry(delayMs: number): Promise<void> {
    if (this.solanaCancelRequested) {
      return Promise.reject(new Error("solana retry cancelled"));
    }
    return new Promise<void>((resolve, reject) => {
      this.solanaPendingRetryReject = reject;
      this.solanaPendingRetryTimer = setTimeout(() => {
        this.solanaPendingRetryTimer = null;
        this.solanaPendingRetryReject = null;
        if (this.solanaCancelRequested) {
          reject(new Error("solana retry cancelled"));
          return;
        }
        resolve();
      }, delayMs);
    });
  }

  /**
   * Execute a Solana RPC call with bounded retry on 429 responses.  Retries
   * honour provider retry-after guidance, are capped in count and delay, and
   * stop immediately on cancellation.  On exhaustion the original rate-limit
   * error is rethrown so the caller can preserve the durable checkpoint.
   */
  private async withSolanaRateLimitRetry<T>(
    operation: string,
    fn: () => Promise<T>,
    maxAttempts = 4,
  ): Promise<T> {
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      attempt++;
      try {
        const result = await fn();
        if (this.solanaRateLimited) {
          this.log.info(
            { operation, attempts: attempt, lastDurableSlot: this.solanaLastDurableSlot },
            "reconciler: Solana rate-limit recovered — resuming from last durable checkpoint",
          );
        }
        this.solanaRateLimited = false;
        this.solanaRetryAfterMs = null;
        return result;
      } catch (err) {
        const { rateLimited, retryAfterMs } = this.parseSolanaRateLimit(err);
        if (!rateLimited) throw err;

        this.solanaRateLimited = true;
        this.solanaRetryAfterMs = retryAfterMs;
        this.solanaRateLimitCount++;
        reconciliationRateLimitResponses.inc({ chain: "solana", operation });
        reconciliationReplayLag.set({ chain: "solana" }, this.solanaReplayLagSlots);

        if (this.solanaCancelRequested) {
          this.log.warn(
            { operation, attempt, lastDurableSlot: this.solanaLastDurableSlot },
            "reconciler: Solana rate-limit retry cancelled — cursor preserved",
          );
          throw err;
        }

        if (attempt >= maxAttempts) {
          this.log.warn(
            {
              operation,
              attempts: attempt,
              retryAfterMs,
              lastDurableSlot: this.solanaLastDurableSlot,
            },
            "reconciler: Solana rate-limit retries exhausted — cursor preserved at last durable checkpoint",
          );
          throw err;
        }

        const delayMs = this.computeSolanaBackoffMs(attempt, retryAfterMs);
        this.log.warn(
          {
            operation,
            attempt,
            maxAttempts,
            delayMs,
            retryAfterMs,
            lastDurableSlot: this.solanaLastDurableSlot,
          },
          "reconciler: Solana RPC rate-limited (429) — backing off before retry",
        );
        await this.waitForSolanaRetry(delayMs);
      }
    }
  }

  /**
   * Execute one full reconciliation run across all configured chains.
   *
   * Run sequence:
   *   1. Initialise cursors from DB (once, on first call).
   *   2. Clear per-run dedup set and policy accumulator.
   *   3. For each chain: assess gap, decide window, replay events, advance cursor.
   *   4. Emit metrics from policy summary.
   *   5. Update status and run-level metrics.
   */
  async run(): Promise<void> {
    return runWithContext(
      {
        requestId: randomUUID(),
        correlationId: `rec-${randomUUID()}`,
        operationClass: "admin",
      },
      () => this._runInternal()
    );
  }

  private async _runInternal(): Promise<void> {
    this.log.info("reconciliation run starting");

    // Seed cursors from DB on first run (startup recovery).
    if (!this.cursorsReady) {
      await this.initCursors();
    }

    // Clear per-run state.
    this.seenSet.clear();
    this.policy.reset();

    let replayed = 0;
    let runOk = true;

    try {
      replayed += await this.reconcileEthereum();
    } catch (err) {
      const code = classifyError(err);
      recordError(code, 'reconciler');
      this.log.error({ err, chain: "ethereum", code }, "reconciler: Ethereum chain run failed");
      reconciliationChainErrors.inc({ chain: "ethereum" });
      runOk = false;
    }

    try {
      replayed += await this.reconcileSoroban();
    } catch (err) {
      const code = classifyError(err);
      recordError(code, 'reconciler');
      this.log.error({ err, chain: "soroban", code }, "reconciler: Soroban chain run failed");
      reconciliationChainErrors.inc({ chain: "soroban" });
      runOk = false;
    }

    try {
      replayed += await this.reconcileSolana();
    } catch (err) {
      const code = classifyError(err);
      recordError(code, 'reconciler');
      this.log.error({ err, chain: "solana", code }, "reconciler: Solana chain run failed");
      reconciliationChainErrors.inc({ chain: "solana" });
      runOk = false;
    }

    // Emit policy metrics.
    this.emitPolicyMetrics();

    // Emit dedup metrics.
    const dedupStats = this.seenSet.getStats();
    if (dedupStats.duplicates > 0) {
      reconciliationDuplicatesSkipped.inc(dedupStats.duplicates);
    }

    // Update run-level status.
    const recovery = this.buildRecoveryReport();
    this.status = {
      lastRunAt: Date.now(),
      lastRunOk: runOk,
      eventsReplayed: replayed,
      cursors: {
        ethereum: this.ethCursor?.getHwm() ?? 0,
        soroban: this.sorobanCursor?.getHwm() ?? 0,
        solana: this.solanaCursor?.getHwm() ?? 0,
      },
      recovery,
    };
    this.logRecoverySummary(recovery);

    if (runOk) {
      reconciliationRuns.inc({ result: "success" });
      reconciliationLastSuccessTimestamp.set(Date.now() / 1000);
    } else {
      reconciliationRuns.inc({ result: "failure" });
      reconciliationErrors.inc();
    }

    reconciliationEventsReplayed.inc(replayed);
    reconciliationLastRun.set(Date.now() / 1000);

    this.log.info(
      {
        replayed,
        runOk,
        dedupStats,
        policySummary: this.policy.getSummary(),
      },
      "reconciliation run complete",
    );
  }

  /**
   * Measure and emit the gap between the persistent cursor and the current
   * chain tip.  Returns the effective fromBlock/fromLedger/fromSlot the
   * reconciler should use — either the cursor position (when the gap is
   * within the lookback window) or tip minus lookback (when the gap is too
   * large to fully cover, which we log as a warning).
   */
  private async computeEthFromBlock(latest: bigint): Promise<bigint> {
    const chainCursor = await this.orders.getChainCursor("ethereum", this.cfg.ethereum.htlcEscrow);
    const minOrderCursor = await this.orders.getMinActiveOrderCursor("ethereum");

    let cursor = chainCursor;
    if (minOrderCursor !== null && minOrderCursor > 0) {
      cursor = cursor > 0 ? Math.min(cursor, minOrderCursor) : minOrderCursor;
    }

    const tip = Number(latest);
    const { from, gap, usedLookbackFallback } = computeIncrementalScanStart(
      cursor,
      tip,
      ETH_LOOKBACK_BLOCKS
    );

    reconciliationGapBlocks.set({ chain: "ethereum" }, gap);
    reconciliationLookbackCoverage.set({ chain: "ethereum" }, Math.min(gap, ETH_LOOKBACK_BLOCKS));

    if (cursor > 0 && gap > ETH_LOOKBACK_BLOCKS) {
      this.log.warn(
        { chain: "ethereum", cursor, tip, gap, lookback: ETH_LOOKBACK_BLOCKS },
        "reconciler: gap exceeds lookback window — some events may be permanently missed; " +
        "increase ETH_LOOKBACK_BLOCKS or trigger a full historical replay"
      );
      reconciliationConflicts.inc({ chain: "ethereum", conflict_type: "gap_exceeds_lookback" });
    } else if (cursor > 0 && !usedLookbackFallback) {
      this.log.info({ chain: "ethereum", cursor, tip, gap }, "reconciler: ethereum incremental scan from chain cursor");
    }

    return BigInt(from);
  }

  private async computeSorobanFromLedger(latestSeq: number): Promise<number> {
    const chainCursor = await this.orders.getChainCursor("stellar", this.cfg.soroban.htlcContract);
    const minOrderCursor = await this.orders.getMinActiveOrderCursor("stellar");

    let cursor = chainCursor;
    if (minOrderCursor !== null && minOrderCursor > 0) {
      cursor = cursor > 0 ? Math.min(cursor, minOrderCursor) : minOrderCursor;
    }

    const { from, gap, usedLookbackFallback } = computeIncrementalScanStart(
      cursor,
      latestSeq,
      SOROBAN_LOOKBACK_LEDGERS
    );

    reconciliationGapBlocks.set({ chain: "stellar" }, gap);
    reconciliationLookbackCoverage.set({ chain: "stellar" }, Math.min(gap, SOROBAN_LOOKBACK_LEDGERS));

    if (cursor > 0 && gap > SOROBAN_LOOKBACK_LEDGERS) {
      this.log.warn(
        { chain: "stellar", cursor, tip: latestSeq, gap, lookback: SOROBAN_LOOKBACK_LEDGERS },
        "reconciler: Soroban gap exceeds lookback window — some events may be permanently missed"
      );
      reconciliationConflicts.inc({ chain: "stellar", conflict_type: "gap_exceeds_lookback" });
    } else if (cursor > 0 && !usedLookbackFallback) {
      this.log.info({ chain: "stellar", cursor, tip: latestSeq, gap }, "reconciler: soroban incremental scan from chain cursor");
    }

    return from;
  }

  private async computeSolanaFromSlot(tipSlot: number): Promise<number> {
    const chainCursor = await this.orders.getChainCursor("solana", this.cfg.solana.programId);
    const minOrderCursor = await this.orders.getMinActiveOrderCursor("solana");

    let cursor = chainCursor;
    if (minOrderCursor !== null && minOrderCursor > 0) {
      cursor = cursor > 0 ? Math.min(cursor, minOrderCursor) : minOrderCursor;
    }

    const { from, gap, usedLookbackFallback } = computeIncrementalScanStart(
      cursor,
      tipSlot,
      SOLANA_LOOKBACK_SLOTS
    );

    reconciliationGapBlocks.set({ chain: "solana" }, gap);
    reconciliationLookbackCoverage.set({ chain: "solana" }, Math.min(gap, SOLANA_LOOKBACK_SLOTS));

    if (cursor > 0 && gap > SOLANA_LOOKBACK_SLOTS) {
      this.log.warn(
        { chain: "solana", cursor, tip: tipSlot, gap, lookback: SOLANA_LOOKBACK_SLOTS },
        "reconciler: Solana gap exceeds lookback window — some events may be permanently missed"
      );
      reconciliationConflicts.inc({ chain: "solana", conflict_type: "gap_exceeds_lookback" });
    } else if (cursor > 0 && !usedLookbackFallback) {
      this.log.info({ chain: "solana", cursor, tip: tipSlot, gap }, "reconciler: solana incremental scan from chain cursor");
    }

    return from;
  }

  private async advanceOrderCursor(
    publicId: string,
    chain: "ethereum" | "stellar" | "solana",
    position: number
  ): Promise<void> {
    if (position <= 0) return;
    switch (chain) {
      case "ethereum":
        await this.orders.advanceOrderLedgerCursor(publicId, { lastEthBlock: position });
        break;
      case "stellar":
        await this.orders.advanceOrderLedgerCursor(publicId, { lastSorobanLedger: position });
        break;
      case "solana":
        await this.orders.advanceOrderLedgerCursor(publicId, { lastSolanaSlot: position });
        break;
    }
  }

  // ─── Ethereum ─────────────────────────────────────────────────────────────

  private async reconcileEthereum(): Promise<number> {
    if (!this.cfg.ethereum.htlcEscrow) return 0;
    if (!this.ethCursor) return 0;

    const address = this.cfg.ethereum.htlcEscrow;
    const latest = await this.ethClient.getBlockNumber();
    const fromBlock = await this.computeEthFromBlock(latest);

    const toBlock = latest;
    const [createdLogs, claimedLogs, refundedLogs] = await Promise.all([
      this.ethClient.getLogs({ address, event: ORDER_CREATED, fromBlock, toBlock }),
      this.ethClient.getLogs({ address, event: ORDER_CLAIMED, fromBlock, toBlock }),
      this.ethClient.getLogs({ address, event: ORDER_REFUNDED, fromBlock, toBlock }),
    ]);

    const failures: ReplayFailureTracker = {
      windowStart: Number(fromBlock),
      lowestFailedBlock: null,
    };
    let replayed = 0;
    replayed += await this.replayEthCreated(createdLogs);
    replayed += await this.replayEthClaimed(claimedLogs);
    replayed += await this.replayEthRefunded(refundedLogs);

    // Persist cursor so the next run knows where we got to.
    await this.orders.setChainCursor("ethereum", Number(latest), this.cfg.ethereum.htlcEscrow);
    replayed += await this.replayEthCreated(createdLogs, failures);
    replayed += await this.replayEthClaimed(claimedLogs, failures);
    replayed += await this.replayEthRefunded(refundedLogs, failures);

    // Persist cursor so the next run knows where we got to. The cursor stops
    // one block below the earliest event that could not be applied, so that
    // event is re-scanned instead of being skipped forever.
    const latestNum = Number(latest);
    const cursorTarget =
      failures.lowestFailedBlock === null
        ? latestNum
        : Math.max(0, Math.min(latestNum, failures.lowestFailedBlock - 1));
    if (failures.lowestFailedBlock !== null) {
      this.log.warn(
        { lowestFailedBlock: failures.lowestFailedBlock, cursorTarget, latest: latestNum },
        "reconciler: ETH replay left unapplied events — cursor held below the first failure",
      );
    }
    await this.orders.setChainCursor("ethereum", cursorTarget);
    return replayed;
  }

  private async replayEthCreated(logs: Log[], failures: ReplayFailureTracker): Promise<number> {
    let n = 0;
    for (const log of logs) {
      const args = (log as any).args as {
        orderId?: bigint;
        hashlock?: `0x${string}`;
        timelock?: bigint;
      };
      if (!args?.hashlock || args.orderId === undefined) continue;

      const logIndex = (log as any).logIndex ?? 0;
      const txHash = log.transactionHash ?? "0x";
      const key = ethEventKey("OrderCreated", txHash, logIndex);
      const semKey = semanticKey("ethereum", "OrderCreated", args.hashlock);

      const conflict = this.seenSet.checkAndMark("ethereum", "OrderCreated", key, semKey);
      if (conflict) {
        this.log.debug({ key, kind: conflict.kind }, "reconciler: ETH OrderCreated dedup skip");
        continue;
      }

      if (await this.isEventProcessed(key)) continue;

      try {
        const order = await this.orders.findByHashlock(args.hashlock);
        if (!order) {
          // Chain has an event for an order we have no announcement for.
          // This is normal for orders announced by other clients; emit a
          // debug log rather than a warning.
          this.log.debug({ hashlock: args.hashlock }, "reconciler: ETH OrderCreated for unknown order — skipping");
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "order_not_found" });
          continue;
        }
        setOrderId(order.publicId);

        const blockNum = safeToNumber(
          log.blockNumber ?? 0n,
          "blockNumber",
          `ETH OrderCreated hashlock=${args.hashlock}`,
          "ethereum",
          (e) => this.log.warn(e, "reconciler: unsafe block number — skipping ETH OrderCreated")
        );
        if (blockNum === null) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "unsafe_integer" });
          continue;
        }

        if (isEventBehindOrderCursor(order.lastEthBlock, blockNum)) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "cursor_already_processed" });
          await this.markEventProcessed(key, "ethereum", "OrderCreated");
          continue;
        }

        const decision = decideDispatch({
          path: "replay",
          mutation: "src_lock",
          incomingSequence: blockNum,
          existingSequence: order.srcLockBlock ?? null,
          alreadyApplied: order.srcOrderId !== null,
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "src_lock", outcome: decision.reason });

        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
          await this.markEventProcessed(key, "ethereum", "OrderCreated");
          // Conflict detection: chain shows a created event but DB is already
          // terminal — this indicates the order completed/refunded in a prior
          // session and is expected during replay of old history.
          if (isTerminal(order.status)) {
            reconciliationConflicts.inc({ chain: "ethereum", conflict_type: "chain_ahead" });
            this.log.info(
              { publicId: order.publicId, status: order.status, hashlock: args.hashlock },
              "reconciler: ETH OrderCreated skipped — order already terminal (expected after refund/complete)"
            );
          }
          continue;
        }

        const timelockNum = safeToNumber(
          args.timelock,
          "timelock",
          `ETH OrderCreated hashlock=${args.hashlock}`,
          "ethereum",
          (e) => this.log.warn(e, "reconciler: unsafe timelock — skipping ETH OrderCreated")
        );
        if (timelockNum === null) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "unsafe_integer" });
          continue;
        }

        await this.orders.recordSrcLock({
          actor: "reconciler",
          publicId: order.publicId,
          orderId: args.orderId.toString(),
          txHash: log.transactionHash ?? "0x",
          blockNumber: blockNum,
          timelock: timelockNum,
        });
        await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
        await this.markEventProcessed(key, "ethereum", "OrderCreated");
        n++;
        reconciliationRestartRecoveryEvents.inc({ chain: "ethereum" });
        this.log.info({ hashlock: args.hashlock }, "reconciler: replayed ETH OrderCreated");
      } catch (err: any) {
        if (err?.message?.includes("cannot record") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "already_applied" });
          await this.markEventProcessed(key, "ethereum", "OrderCreated");
          const blockNum = safeToNumber(
            log.blockNumber ?? 0n,
            "blockNumber",
            `ETH OrderCreated catch hashlock=${args?.hashlock}`,
            "ethereum",
            () => {}
          );
          if (blockNum !== null && args?.hashlock) {
            const order = await this.orders.findByHashlock(args.hashlock);
            if (order) await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
          }
          continue;
        }
        this.trackReplayFailure(failures, log);
        this.log.warn({ err, hashlock: args.hashlock }, "reconciler: ETH created replay error");
      }
    }
    return n;
  }

  private async replayEthClaimed(logs: Log[], failures: ReplayFailureTracker): Promise<number> {
    let n = 0;
    for (const log of logs) {
      const args = (log as any).args as { orderId: bigint; preimage: `0x${string}` };
      if (!args?.orderId || !args?.preimage) continue;

      const logIndex = (log as any).logIndex ?? 0;
      const txHash = log.transactionHash ?? "0x";
      const key = ethEventKey("OrderClaimed", txHash, logIndex);
      const semKey = semanticKey("ethereum", "OrderClaimed", args.orderId.toString());

      const conflict = this.seenSet.checkAndMark("ethereum", "OrderClaimed", key, semKey);
      if (conflict) continue;

      if (await this.isEventProcessed(key)) continue;

      try {
        const order = await this.orders.findBySrcOrderId("ethereum", args.orderId.toString());
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "order_not_found" });
          continue;
        }
        setOrderId(order.publicId);

        const blockNum = safeToNumber(
          log.blockNumber ?? 0n,
          "blockNumber",
          `ETH OrderClaimed orderId=${args.orderId}`,
          "ethereum",
          (e) => this.log.warn(e, "reconciler: unsafe block number — skipping ETH OrderClaimed")
        );
        if (blockNum === null) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "unsafe_integer" });
          continue;
        }

        if (isEventBehindOrderCursor(order.lastEthBlock, blockNum)) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "cursor_already_processed" });
          await this.markEventProcessed(key, "ethereum", "OrderClaimed");
          continue;
        }

        const decision = decideDispatch({
          path: "replay",
          mutation: "secret_reveal",
          incomingSequence: blockNum,
          existingSequence: null,
          alreadyApplied: order.preimage !== null,
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "secret_reveal", outcome: decision.reason });

        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
          await this.markEventProcessed(key, "ethereum", "OrderClaimed");
          continue;
        }

        if (!validatePreimage(args.preimage, order.hashlock)) {
          reconciliationConflicts.inc({ chain: "ethereum", conflict_type: "terminal_clash" });
          this.log.warn(
            { orderId: args.orderId.toString(), publicId: order.publicId, hashlock: order.hashlock },
            "reconciler: ETH OrderClaimed preimage/hashlock mismatch — chain evidence disagrees with DB record; manual review required"
          );
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "preimage_mismatch" });
          await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
          await this.markEventProcessed(key, "ethereum", "OrderClaimed");
          continue;
        }

        await this.orders.recordSecret(order.publicId, args.preimage, log.transactionHash ?? "0x", null, "reconciler");
        await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
        await this.markEventProcessed(key, "ethereum", "OrderClaimed");
        n++;
        reconciliationRestartRecoveryEvents.inc({ chain: "ethereum" });
        this.log.info({ orderId: args.orderId.toString() }, "reconciler: replayed ETH OrderClaimed");
      } catch (err: any) {
        if (err?.message?.includes("cannot record") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "already_applied" });
          await this.markEventProcessed(key, "ethereum", "OrderClaimed");
          const blockNum = safeToNumber(log.blockNumber ?? 0n, "blockNumber", "ETH OrderClaimed catch", "ethereum", () => {});
          if (blockNum !== null) {
            const order = args?.orderId
              ? await this.orders.findBySrcOrderId("ethereum", args.orderId.toString())
              : null;
            if (order) await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
          }
          continue;
        }
        this.trackReplayFailure(failures, log);
        this.log.warn({ err }, "reconciler: ETH claimed replay error");
      }
    }
    return n;
  }

  private async replayEthRefunded(logs: Log[], failures: ReplayFailureTracker): Promise<number> {
    let n = 0;
    for (const log of logs) {
      const args = (log as any).args as { orderId?: bigint };
      if (!args?.orderId) continue;

      const logIndex = (log as any).logIndex ?? 0;
      const txHash = log.transactionHash ?? "0x";
      const key = ethEventKey("OrderRefunded", txHash, logIndex);
      const semKey = semanticKey("ethereum", "OrderRefunded", args.orderId.toString());

      const conflict = this.seenSet.checkAndMark("ethereum", "OrderRefunded", key, semKey);
      if (conflict) continue;

      if (await this.isEventProcessed(key)) continue;

      try {
        const order = await this.orders.findBySrcOrderId("ethereum", args.orderId.toString());
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "order_not_found" });
          continue;
        }
        setOrderId(order.publicId);

        const blockNum = safeToNumber(
          log.blockNumber ?? 0n,
          "blockNumber",
          `ETH OrderRefunded orderId=${args.orderId}`,
          "ethereum",
          (e) => this.log.warn(e, "reconciler: unsafe block number — skipping ETH OrderRefunded")
        );
        if (blockNum === null) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "unsafe_integer" });
          continue;
        }

        if (isEventBehindOrderCursor(order.lastEthBlock, blockNum)) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "cursor_already_processed" });
          await this.markEventProcessed(key, "ethereum", "OrderRefunded");
          continue;
        }

        const decision = decideDispatch({
          path: "replay",
          mutation: "refund",
          incomingSequence: blockNum,
          existingSequence: order.srcLockBlock ?? null,
          alreadyApplied: order.status === "refunded" || order.status === "completed",
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "refund", outcome: decision.reason });

        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
          await this.markEventProcessed(key, "ethereum", "OrderRefunded");
          // DB says completed but chain shows refund — that's an ambiguous conflict.
          if (order.status === "completed") {
            reconciliationConflicts.inc({ chain: "ethereum", conflict_type: "terminal_clash" });
            this.log.error(
              { publicId: order.publicId, orderId: args.orderId.toString() },
              "reconciler: ETH OrderRefunded conflicts with DB status=completed — ambiguous terminal state; manual review required"
            );
          }
          continue;
        }

        await this.orders.markStatus(order.publicId, "refunded", "reconciler");
        await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
        await this.markEventProcessed(key, "ethereum", "OrderRefunded");
        n++;
        reconciliationRestartRecoveryEvents.inc({ chain: "ethereum" });
        this.log.info({ orderId: args.orderId.toString() }, "reconciler: replayed ETH OrderRefunded");
      } catch (err: any) {
        if (err?.message?.includes("cannot transition") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "ethereum", reason: "already_applied" });
          await this.markEventProcessed(key, "ethereum", "OrderRefunded");
          const blockNum = safeToNumber(log.blockNumber ?? 0n, "blockNumber", "ETH OrderRefunded catch", "ethereum", () => {});
          if (blockNum !== null) {
            const order = args?.orderId
              ? await this.orders.findBySrcOrderId("ethereum", args.orderId.toString())
              : null;
            if (order) await this.advanceOrderCursor(order.publicId, "ethereum", blockNum);
          }
          continue;
        }
        this.trackReplayFailure(failures, log);
        this.log.warn({ err }, "reconciler: ETH refunded replay error");
      }
    }
    return n;
  }

  // ─── Soroban ──────────────────────────────────────────────────────────────

  private async reconcileSoroban(): Promise<number> {
    if (!this.cfg.soroban.htlcContract) return 0;
    if (!this.sorobanCursor) return 0;

    const contractId = this.cfg.soroban.htlcContract;
    const latest = await this.sorobanServer.getLatestLedger();
    const tip = latest.sequence;

    const assessment = this.sorobanCursor.assess(tip);
    const decision = buildReplayDecision("soroban", assessment);
    this.policy.recordDecision(decision);

    if (decision.windowSize === 0) {
      this.log.debug({ chain: "soroban", hwm: assessment.hwm, tip }, "reconciler: Soroban up to date");
      return 0;
    }

    this.log.info(
      {
        chain: "soroban",
        fromBlock: decision.fromBlock,
        toBlock: decision.toBlock,
        windowSize: decision.windowSize,
        gapSeverity: decision.gapSeverity,
      },
      "reconciler: Soroban replay window",
    );

    let replayed = 0;
    let eventIndex = 0;
    let pageCursor: string | undefined = this.sorobanRpcCursor;

    try {
      do {
        const events = await this.sorobanServer.getEvents({
          filters: [{ type: "contract", contractIds: [contractId] }],
          startLedger: pageCursor ? undefined : decision.fromBlock,
          cursor: pageCursor,
          limit: 200,
        });

        for (const ev of events.events) {
          replayed += await this.replaySorobanEvent(ev, eventIndex++);
        }

        pageCursor = events.cursor ?? undefined;
        this.sorobanRpcCursor = pageCursor;
        if (events.events.length < 200) break;
      } while (pageCursor);

      await this.orders.setChainCursor("stellar", latest.sequence, this.cfg.soroban.htlcContract);
      await this.orders.setChainCursor("stellar", tip);
    } catch (err) {
      // Stale page cursor — clear it so the next run re-scans from HWM.
      this.sorobanRpcCursor = undefined;
      this.log.warn({ err }, "reconciler: Soroban fetch failed — page cursor reset");
      throw err; // Let the caller count this as a chain error.
    }

    this.sorobanCursor.advance(tip);
    return replayed;
  }

  private async replaySorobanEvent(ev: any, eventIndex: number = 0): Promise<number> {
    const result = decodeHtlcEvent(ev.topic ?? [], ev.value);

    if (isMalformedEvent(result)) {
      sorobanDecodeErrors.inc({ reason: result.reason });
      this.log.warn(
        { ledger: ev.ledger, txHash: ev.txHash, kind: result.kind, reason: result.reason },
        "reconciler: Soroban event payload malformed — skipping"
      );
      reconciliationEventsSkipped.inc({ chain: "stellar", reason: "malformed_payload" });
      return 0;
    }

    if (result === null) return 0;

    // Dedup: skip events already seen in this reconciler run.
    const sorobanEventTypeMap = { created: "OrderCreated", claimed: "OrderClaimed", refunded: "OrderRefunded" } as const;
    const sorobanEvType = sorobanEventTypeMap[result.kind];
    const sorobanIdentifier = result.kind === "created" ? result.hashlock : result.orderId.toString();
    const sorobanDedupKey = sorobanEventKey(sorobanEvType, ev.txHash ?? "", ev.ledger ?? 0, eventIndex);
    const sorobanSemKey = semanticKey("soroban", sorobanEvType, sorobanIdentifier);
    if (this.seenSet.checkAndMark("soroban", sorobanEvType, sorobanDedupKey, sorobanSemKey)) {
      reconciliationDuplicatesSkipped.inc();
      return 0;
    }

    if (!(await this.claimEvent(sorobanDedupKey, "soroban", sorobanEvType))) return 0;

    if (result.kind === "created") {
      try {
        const order = await this.orders.findByHashlock(result.hashlock);
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "order_not_found" });
          return 0;
        }
        setOrderId(order.publicId);
        if (isEventBehindOrderCursor(order.lastSorobanLedger, ev.ledger)) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "cursor_already_processed" });
          return 0;
        }
        const decision = decideDispatch({
          path: "replay",
          mutation: "src_lock",
          incomingSequence: ev.ledger,
          existingSequence: order.srcLockBlock ?? null,
          alreadyApplied: order.srcOrderId !== null,
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "src_lock", outcome: decision.reason });
        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
          if (isTerminal(order.status)) {
            reconciliationConflicts.inc({ chain: "stellar", conflict_type: "chain_ahead" });
          }
          return 0;
        }
        await this.orders.recordSrcLock({
          actor: "reconciler",
          publicId: order.publicId,
          orderId: result.orderId.toString(),
          txHash: ev.txHash,
          blockNumber: ev.ledger,
          timelock: result.timelock,
        });
        await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
        reconciliationRestartRecoveryEvents.inc({ chain: "stellar" });
        this.log.info({ hashlock: result.hashlock }, "reconciler: replayed Soroban created");
        return 1;
      } catch (err: any) {
        if (err?.message?.includes("cannot record") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "already_applied" });
          const order = await this.orders.findByHashlock(result.hashlock);
          if (order) await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
          return 0;
        }
        this.log.warn({ err, hashlock: result.hashlock }, "reconciler: Soroban created replay error");
        return 0;
      }
    }

    if (result.kind === "claimed") {
      try {
        const order = await this.orders.findBySrcOrderId("stellar", result.orderId.toString());
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "order_not_found" });
          return 0;
        }
        setOrderId(order.publicId);
        if (isEventBehindOrderCursor(order.lastSorobanLedger, ev.ledger)) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "cursor_already_processed" });
          return 0;
        }
        const decision = decideDispatch({
          path: "replay",
          mutation: "secret_reveal",
          incomingSequence: ev.ledger,
          existingSequence: null,
          alreadyApplied: order.preimage !== null,
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "secret_reveal", outcome: decision.reason });
        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
          return 0;
        }
        if (!validatePreimage(result.preimage, order.hashlock)) {
          reconciliationConflicts.inc({ chain: "stellar", conflict_type: "terminal_clash" });
          this.log.warn(
            { orderId: result.orderId.toString(), publicId: order.publicId },
            "reconciler: Soroban claimed preimage/hashlock mismatch — chain evidence disagrees; manual review required"
          );
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "preimage_mismatch" });
          await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
          return 0;
        }
        await this.orders.recordSecret(order.publicId, result.preimage, ev.txHash, null, "reconciler");
        await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
        reconciliationRestartRecoveryEvents.inc({ chain: "stellar" });
        this.log.info({ orderId: result.orderId.toString() }, "reconciler: replayed Soroban claimed");
        return 1;
      } catch (err: any) {
        if (err?.message?.includes("cannot record") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "already_applied" });
          const order = await this.orders.findBySrcOrderId("stellar", result.orderId.toString());
          if (order) await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
          return 0;
        }
        this.log.warn({ err }, "reconciler: Soroban claimed replay error");
        return 0;
      }
    }

    if (result.kind === "refunded") {
      try {
        const order = await this.orders.findBySrcOrderId("stellar", result.orderId.toString());
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "order_not_found" });
          return 0;
        }
        setOrderId(order.publicId);
        if (isEventBehindOrderCursor(order.lastSorobanLedger, ev.ledger)) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "cursor_already_processed" });
          return 0;
        }
        const decision = decideDispatch({
          path: "replay",
          mutation: "refund",
          incomingSequence: ev.ledger,
          existingSequence: order.srcLockBlock ?? null,
          alreadyApplied: order.status === "refunded" || order.status === "completed",
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "refund", outcome: decision.reason });
        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
          if (order.status === "completed") {
            reconciliationConflicts.inc({ chain: "stellar", conflict_type: "terminal_clash" });
            this.log.error(
              { publicId: order.publicId, orderId: result.orderId.toString() },
              "reconciler: Soroban OrderRefunded conflicts with DB status=completed — manual review required"
            );
          }
          return 0;
        }
        await this.orders.markStatus(order.publicId, "refunded", "reconciler");
        await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
        reconciliationRestartRecoveryEvents.inc({ chain: "stellar" });
        this.log.info({ orderId: result.orderId.toString() }, "reconciler: replayed Soroban refunded");
        return 1;
      } catch (err: any) {
        if (err?.message?.includes("cannot transition") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "stellar", reason: "already_applied" });
          const order = await this.orders.findBySrcOrderId("stellar", result.orderId.toString());
          if (order) await this.advanceOrderCursor(order.publicId, "stellar", ev.ledger);
          return 0;
        }
        this.log.warn({ err }, "reconciler: Soroban refunded replay error");
        return 0;
      }
    }

    return 0;
  }

  // ─── Solana ───────────────────────────────────────────────────────────────

  private async reconcileSolana(): Promise<number> {
    if (!this.cfg.solana.programId || this.cfg.solana.programId === "PLACEHOLDER") return 0;
    if (!this.solanaCursor) return 0;

    // The durable checkpoint is the source of truth for resuming after a
    // rate-limit failure.  Never advance past it until the run succeeds.
    const durableSlot = await this.orders.getChainCursor("solana");
    this.solanaLastDurableSlot = durableSlot;

    const tip = await this.withSolanaRateLimitRetry("getSlot", () =>
      this.solanaConn.getSlot(this.cfg.solana.commitment),
    );
    this.solanaReplayLagSlots = Math.max(0, tip - durableSlot);
    reconciliationReplayLag.set({ chain: "solana" }, this.solanaReplayLagSlots);

    const assessment = this.solanaCursor.assess(tip);
    const decision = buildReplayDecision("solana", assessment);
    this.policy.recordDecision(decision);

    if (decision.windowSize === 0) {
      this.log.debug({ chain: "solana", hwm: assessment.hwm, tip }, "reconciler: Solana up to date");
      return 0;
    }

    this.log.info(
      {
        chain: "solana",
        fromBlock: decision.fromBlock,
        toBlock: decision.toBlock,
        windowSize: decision.windowSize,
        gapSeverity: decision.gapSeverity,
      },
      "reconciler: Solana replay window",
    );

    const programPk = new PublicKey(this.cfg.solana.programId);
    const minContextSlot = Math.max(0, decision.fromBlock);

    let replayed = 0;
    try {
      const slot = await this.withSolanaRateLimitRetry("getSlot", () =>
        this.solanaConn.getSlot(this.cfg.solana.commitment),
      );
      const minSlot = await this.computeSolanaFromSlot(slot);

      const sigs = await this.withSolanaRateLimitRetry("getSignaturesForAddress", () =>
        this.solanaConn.getSignaturesForAddress(programPk, {
          limit: 1000,
          minContextSlot,
        }),
      );

      for (const sigInfo of sigs) {
        if (sigInfo.err) continue;
        // Only process signatures within our window.
        if (sigInfo.slot < decision.fromBlock || sigInfo.slot > decision.toBlock) continue;
        try {
          const tx = await this.withSolanaRateLimitRetry("getParsedTransaction", () =>
            this.solanaConn.getParsedTransaction(sigInfo.signature, {
              commitment: "confirmed",
              maxSupportedTransactionVersion: 0,
            }),
          );
          if (!tx?.meta) continue;
          if (tx.meta.err) {
            this.log.warn(
              { sig: sigInfo.signature, err: tx.meta.err },
              "reconciler: Solana transaction failed on-chain; skipping event replay"
            );
            continue;
          }
          if (!tx.meta.logMessages) continue;
          replayed += await this.replaySolanaLogs(
            sigInfo.signature,
            tx.meta.logMessages,
            sigInfo.slot ?? 0
          );
        } catch (err) {
          this.log.warn({ sig: sigInfo.signature, err }, "reconciler: Solana tx fetch failed");
        }
      }

      await this.orders.setChainCursor("solana", slot, this.cfg.solana.programId);
      await this.orders.setChainCursor("solana", slot);
      this.solanaLastDurableSlot = slot;
    } catch (err) {
      // Rate-limit or fetch failure: preserve the last durable checkpoint so
      // the next run resumes from it without a cursor gap.
      this.log.warn(
        { err, lastDurableSlot: this.solanaLastDurableSlot, rateLimited: this.solanaRateLimited },
        "reconciler: Solana signatures fetch failed — cursor preserved at last durable checkpoint",
      );
      throw err;
    }

    this.solanaCursor.advance(tip);
    return replayed;
  }

  private async replaySolanaLogs(sig: string, logs: string[], slot: number): Promise<number> {
    let eventType: string | null = null;
    const payload: Record<string, unknown> = {};

    for (const line of logs) {
      if (line.includes("OrderCreated")) eventType = "OrderCreated";
      if (line.includes("OrderClaimed")) eventType = "OrderClaimed";
      if (line.includes("OrderRefunded")) eventType = "OrderRefunded";
      const jsonMatch = line.match(/\{.*\}/);
      if (jsonMatch) {
        try { Object.assign(payload, JSON.parse(jsonMatch[0])); } catch { /* skip */ }
      }
    }

    if (!eventType) return 0;

    if (eventType === "OrderCreated") {
      const { hashlock, orderId, timelock } = payload as {
        hashlock?: string; orderId?: string; timelock?: number;
      };
      if (!hashlock || !orderId) return 0;

      const key = solanaEventKey("OrderCreated", sig);
      const semKey = semanticKey("solana", "OrderCreated", hashlock);
      const conflict = this.seenSet.checkAndMark("solana", "OrderCreated", key, semKey);
      if (conflict) return 0;

      try {
        const order = await this.orders.findByHashlock(hashlock);
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "order_not_found" });
          return 0;
        }
        setOrderId(order.publicId);
        if (isEventBehindOrderCursor(order.lastSolanaSlot, slot)) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "cursor_already_processed" });
          await this.claimEvent(key, "solana", "OrderCreated");
          return 0;
        }
        const decision = decideDispatch({
          path: "replay",
          mutation: "src_lock",
          incomingSequence: slot,
          existingSequence: order.srcLockBlock ?? null,
          alreadyApplied: order.srcOrderId !== null,
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "src_lock", outcome: decision.reason });
        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "solana", slot);
          await this.claimEvent(key, "solana", "OrderCreated");
          if (isTerminal(order.status)) {
            reconciliationConflicts.inc({ chain: "solana", conflict_type: "chain_ahead" });
          }
          return 0;
        }
        await this.orders.recordSrcLock({ actor: "reconciler", publicId: order.publicId, orderId, txHash: sig, blockNumber: slot, timelock: timelock ?? 0 });
        await this.advanceOrderCursor(order.publicId, "solana", slot);
        await this.claimEvent(key, "solana", "OrderCreated");
        reconciliationRestartRecoveryEvents.inc({ chain: "solana" });
        return 1;
      } catch (err: any) {
        if (err?.message?.includes("cannot record") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "already_applied" });
          const order = hashlock ? await this.orders.findByHashlock(hashlock) : null;
          if (order) {
            await this.advanceOrderCursor(order.publicId, "solana", slot);
            await this.claimEvent(key, "solana", "OrderCreated");
          }
          return 0;
        }
        this.log.warn({ err, hashlock }, "reconciler: Solana OrderCreated replay error");
        return 0;
      }
    }

    if (eventType === "OrderClaimed") {
      const { preimage, orderId } = payload as { preimage?: string; orderId?: string };
      if (!preimage || !orderId) return 0;

      const key = solanaEventKey("OrderClaimed", sig);
      const semKey = semanticKey("solana", "OrderClaimed", orderId);
      const conflict = this.seenSet.checkAndMark("solana", "OrderClaimed", key, semKey);
      if (conflict) return 0;

      try {
        const order = await this.orders.findBySrcOrderId("solana", orderId);
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "order_not_found" });
          return 0;
        }
        setOrderId(order.publicId);
        if (isEventBehindOrderCursor(order.lastSolanaSlot, slot)) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "cursor_already_processed" });
          await this.claimEvent(key, "solana", "OrderClaimed");
          return 0;
        }
        const decision = decideDispatch({
          path: "replay",
          mutation: "secret_reveal",
          incomingSequence: slot,
          existingSequence: null,
          alreadyApplied: order.preimage !== null,
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "secret_reveal", outcome: decision.reason });
        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "solana", slot);
          await this.claimEvent(key, "solana", "OrderClaimed");
          return 0;
        }
        if (!validatePreimage(preimage, order.hashlock)) {
          reconciliationConflicts.inc({ chain: "solana", conflict_type: "terminal_clash" });
          this.log.warn({ orderId, publicId: order.publicId }, "reconciler: Solana OrderClaimed preimage/hashlock mismatch — manual review required");
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "preimage_mismatch" });
          await this.advanceOrderCursor(order.publicId, "solana", slot);
          await this.claimEvent(key, "solana", "OrderClaimed");
          return 0;
        }
        await this.orders.recordSecret(order.publicId, preimage, sig, null, "reconciler");
        await this.advanceOrderCursor(order.publicId, "solana", slot);
        await this.claimEvent(key, "solana", "OrderClaimed");
        reconciliationRestartRecoveryEvents.inc({ chain: "solana" });
        return 1;
      } catch (err: any) {
        if (err?.message?.includes("cannot record") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "already_applied" });
          const order = orderId ? await this.orders.findBySrcOrderId("solana", orderId) : null;
          if (order) {
            await this.advanceOrderCursor(order.publicId, "solana", slot);
            await this.claimEvent(key, "solana", "OrderClaimed");
          }
          return 0;
        }
        this.log.warn({ err }, "reconciler: Solana OrderClaimed replay error");
        return 0;
      }
    }

    if (eventType === "OrderRefunded") {
      const { orderId } = payload as { orderId?: string };
      if (!orderId) return 0;

      const key = solanaEventKey("OrderRefunded", sig);
      const semKey = semanticKey("solana", "OrderRefunded", orderId);
      const conflict = this.seenSet.checkAndMark("solana", "OrderRefunded", key, semKey);
      if (conflict) return 0;

      try {
        const order = await this.orders.findBySrcOrderId("solana", orderId);
        if (!order) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "order_not_found" });
          return 0;
        }
        setOrderId(order.publicId);
        if (isEventBehindOrderCursor(order.lastSolanaSlot, slot)) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "cursor_already_processed" });
          await this.claimEvent(key, "solana", "OrderRefunded");
          return 0;
        }
        const decision = decideDispatch({
          path: "replay",
          mutation: "refund",
          incomingSequence: slot,
          existingSequence: order.srcLockBlock ?? null,
          alreadyApplied: order.status === "refunded" || order.status === "completed",
        });
        workflowDispatchDecisions.inc({ path: "replay", mutation: "refund", outcome: decision.reason });
        if (!decision.shouldApply) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: decision.reason });
          await this.advanceOrderCursor(order.publicId, "solana", slot);
          await this.claimEvent(key, "solana", "OrderRefunded");
          if (order.status === "completed") {
            reconciliationConflicts.inc({ chain: "solana", conflict_type: "terminal_clash" });
            this.log.error({ publicId: order.publicId, orderId }, "reconciler: Solana OrderRefunded conflicts with DB status=completed — manual review required");
          }
          return 0;
        }
        await this.orders.markStatus(order.publicId, "refunded", "reconciler");
        await this.advanceOrderCursor(order.publicId, "solana", slot);
        await this.claimEvent(key, "solana", "OrderRefunded");
        reconciliationRestartRecoveryEvents.inc({ chain: "solana" });
        return 1;
      } catch (err: any) {
        if (err?.message?.includes("cannot transition") || err?.message?.includes("terminal")) {
          reconciliationEventsSkipped.inc({ chain: "solana", reason: "already_applied" });
          const order = orderId ? await this.orders.findBySrcOrderId("solana", orderId) : null;
          if (order) {
            await this.advanceOrderCursor(order.publicId, "solana", slot);
            await this.claimEvent(key, "solana", "OrderRefunded");
          }
          return 0;
        }
        this.log.warn({ err }, "reconciler: Solana OrderRefunded replay error");
        return 0;
      }
    }

    return 0;
  }

  /**
   * Build the operator-facing recovery report for the run that just finished.
   *
   * Uses each replay decision's effective `toBlock` as the tip and recomputes
   * the scanner's actual from/to per chain, so the report is consistent with
   * what was scanned even after a lookback fallback or forced re-sync.
   */
  private buildRecoveryReport(): RecoveryReport {
    const hwmByChain: Record<string, number> = {
      ethereum: this.ethCursor?.getHwm() ?? 0,
      stellar: this.sorobanCursor?.getHwm() ?? 0,
      solana: this.solanaCursor?.getHwm() ?? 0,
    };

    const inputs: ChainRecoveryInput[] = this.policy.getDecisions().map((decision) => ({
      chain: decision.chain as Chain,
      hwm: hwmByChain[decision.chain] ?? 0,
      tip: decision.toBlock,
      fromBlock: decision.fromBlock,
    }));

    return buildRecoveryReport(inputs);
  }

  /**
   * Log the recovery replay summary with an appropriate level per overall
   * verdict: info while catching up, warn when at risk, error on forced
   * re-sync (events may have been permanently missed).
   */
  private logRecoverySummary(recovery: RecoveryReport): void {
    if (recovery.chainSummaries.length === 0) return;
    const message = formatRecoveryReport(recovery);
    switch (recovery.overall) {
      case "intervention_required":
        this.log.error({ recovery: recovery.chainSummaries, overall: recovery.overall }, message);
        break;
      case "at_risk":
        this.log.warn({ recovery: recovery.chainSummaries, overall: recovery.overall }, message);
        break;
      case "recovering":
        this.log.info({ recovery: recovery.chainSummaries, overall: recovery.overall }, message);
        break;
      default:
        break; // healthy — nothing to flag; regular run logs cover it.
    }
  }

  private emitPolicyMetrics(): void {
    for (const decision of this.policy.getDecisions()) {
      reconciliationGapBlocks.set({ chain: decision.chain }, decision.toBlock - decision.fromBlock);
      reconciliationLookbackCoverage.set({ chain: decision.chain }, decision.windowSize);

      if (decision.forcedHistoricalResync) {
        this.log.warn(
          {
            chain: decision.chain,
            fromBlock: decision.fromBlock,
            toBlock: decision.toBlock,
            gapSeverity: decision.gapSeverity,
            lookbackExceeded: decision.lookbackExceeded,
          },
          "reconciler: forced historical re-sync triggered — gap exceeds 3× lookback window; events before the window may be permanently missed"
        );
        reconciliationConflicts.inc({ chain: decision.chain, conflict_type: "forced_historical_resync" });
      }
    }
  }
}
