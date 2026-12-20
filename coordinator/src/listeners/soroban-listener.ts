import { createHash, randomUUID } from "node:crypto";
import { rpc } from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import type { Logger } from "pino";
import type { CoordinatorConfig } from "../config.js";
import type { OrderService } from "../services/order-service.js";
import { runWithContext, setOrderId } from "../request-context.js";
import {
  observeListenerEventProcessing,
  recordListenerProgress,
  sorobanDecodeErrors,
  sorobanOutOfOrderEventsTotal,
  sorobanListenerLastPollTimestampSeconds,
  sorobanListenerEventAgeSeconds,
  sorobanListenerStalenessState,
  workflowDispatchDecisions,
  listenerCheckpointPersistTotal,
  listenerCheckpointLedger,
  listenerReplayWindowLedgers,
  listenerReplayEventsTotal,
  listenerRecoveryRunsTotal,
  listenerCursorResetsTotal,
} from "../metrics.js";
import {
  decodeHtlcEvent,
  isMalformedEvent,
  type DecodedHtlcEvent,
} from "../soroban-events.js";
import {
  decideDispatch,
  type WorkflowPath,
  type WorkflowMutation,
} from "../services/workflow-priority-policy.js";
import type { SorobanRecoveryMarker } from "../persistence/orders-repo.js";

/** Maximum ledger gap before we treat it as a node inconsistency and re-scan. */
const MAX_LEDGER_GAP = 100;

/**
 * Staleness thresholds for the Soroban listener health signal.
 *
 * These are wall-clock ages, not block counts.  A listener can be at the
 * chain tip (zero lag) but still be "degraded" if the poll loop has stalled
 * or the node is returning empty responses while the chain is advancing.
 */
const STALENESS_DEGRADED_THRESHOLD_MS = 120_000;  // 2 min → degraded
const STALENESS_STALE_THRESHOLD_MS    = 300_000;  // 5 min → stale

/**
 * Upper bound on the ledger span a single bounded replay/recovery pass will
 * scan.  Sized at ~48h of Stellar ledgers (~5s/ledger) — the same window the
 * reconciler uses.  If the checkpoint is further behind than this we can only
 * cover the tail; the periodic reconciler backfills the remainder and we log
 * the shortfall so operators can trigger a full historical replay if needed.
 */
const MAX_REPLAY_LEDGERS = 34_560;

/** Page size for the getEvents scan during bounded replay/recovery. */
const REPLAY_PAGE_LIMIT = 200;

/**
 * Maximum number of processed event keys retained in the in-process
 * deduplication cache (same sizing rationale as the Ethereum listener).
 */
const DEDUP_CACHE_MAX = 10_000;

// ─── Typed RPC event shape ────────────────────────────────────────────────────

/**
 * Minimal typed wrapper for the raw Soroban RPC event returned by
 * `rpc.Server.getEvents()`.  The full type is not exported by the SDK at
 * the version we use, so we extract the relevant slice.
 */
interface SorobanRpcEvent {
  id?: string;
  pagingToken?: string;
  ledger: number;
  txHash: string;
  /** Array of xdr.ScVal — the published topics. */
  topic: xdr.ScVal[];
  /** Single xdr.ScVal — the published data (a Soroban Vec/tuple). */
  value: xdr.ScVal;
  eventIndex?: number;
  inSuccessfulContractCall?: boolean;
}

// ─── SorobanListener ─────────────────────────────────────────────────────────

/**
 * Polls the Soroban RPC for HTLC contract events and feeds them into
 * the OrderService.
 *
 * Stellar consensus is BFT-finalized so true chain reorgs cannot occur,
 * but we guard against three classes of node-level inconsistency:
 *
 *  1. Out-of-order delivery  — ledger sequence goes backwards.
 *     Detected per-event: skip and warn.
 *
 *  2. Ledger gap             — cursor jumps forward by more than MAX_LEDGER_GAP.
 *     Detected per-event: run a bounded replay of the missed range from the
 *     last safe ledger instead of silently jumping to the tip.
 *
 *  3. Stale / expired cursor — the RPC node no longer recognises our cursor
 *     (e.g. node restarted, history window pruned).
 *     Detected on RPC error: reset cursor and replay from the last safe ledger.
 *
 * Durable checkpointing & replay-recovery
 * ───────────────────────────────────────
 * The listener persists a {@link SorobanCheckpoint} (last safe ledger,
 * effective cursor, contract id, recovery marker) after every poll.  On
 * startup it loads that checkpoint and resumes from the last safe point
 * rather than reprocessing from scratch or jumping blindly to the chain tip.
 * If the checkpoint is marked for replay (a gap / stale cursor / restart was
 * observed and not yet reconciled), or a cursor reset happens in-loop, the
 * listener runs a bounded replay of the missed ledger range.  Idempotency is
 * guaranteed by the in-process dedup cache plus the {@link decideDispatch}
 * policy, so replayed events never create duplicate source-lock, secret-reveal,
 * or refunded transitions.
 *
 * Event decoding
 * ──────────────
 * All decoding is delegated to {@link decodeHtlcEvent} from `soroban-events.ts`,
 * which is the single canonical decoder shared with the reconciler.  A
 * {@link MalformedEventError} is counted and logged as an operational failure;
 * it does NOT stall the poll loop.  An `null` result (unknown/governance topic)
 * is silently skipped.
 */
export class SorobanListener {
  private readonly server: rpc.Server;
  private readonly log: Logger;
  private cursor: string | undefined;
  private stopped = false;
  private startingOrStarted = false;
  private lastProcessedLedger = 0;
  /** The HTLC contract this listener is bound to; set in start(). */
  private contractId: string | undefined;

  /**
   * In-process event deduplication cache.
   * Key: `"<kind>:<txHash>"` — e.g. `"created:0xabc…"`.
   * Bounded at DEDUP_CACHE_MAX entries; oldest evicted on overflow.
   */
  private readonly processedEventKeys = new Map<string, true>();

  /** Wall-clock ms when the last poll iteration completed successfully. */
  private lastPollTimestampMs = 0;
  /** Wall-clock ms when the last HTLC lifecycle event was applied (any kind). */
  private lastEventTimestampMs = 0;

  constructor(
    private readonly cfg: CoordinatorConfig,
    private readonly orders: OrderService,
    log: Logger
  ) {
    this.log = log.child({ component: "SorobanListener" });
    this.server = new rpc.Server(cfg.soroban.rpcUrl, {
      allowHttp: cfg.soroban.rpcUrl.startsWith("http://"),
    });
  }

  start(): void {
    if (this.startingOrStarted) return;
    if (!this.cfg.soroban.htlcContract) {
      this.log.warn(
        "SOROBAN_HTLC contract not configured - Soroban listener disabled"
      );
      return;
    }
    const contractId = this.cfg.soroban.htlcContract;
    this.startingOrStarted = true;
    this.contractId = contractId;
    this.log.info({ contract: contractId }, "starting");
    void this.bootstrapAndLoop(contractId);
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * Returns a snapshot of the listener's current staleness state for health
   * checks and telemetry dashboards.
   *
   * State classification:
   *   `inactive`  — listener never started (contract not configured or start()
   *                 not yet called).
   *   `connected` — poll loop is running and within normal thresholds.
   *   `degraded`  — no successful poll for > 2 minutes.
   *   `stale`     — no successful poll for > 5 minutes.
   *
   * `lastEventAgeSeconds` is –1 when no HTLC lifecycle event has been observed
   * yet in this session (i.e. the contract has been idle since startup).
   */
  getStalenessInfo(): {
    state: "connected" | "degraded" | "stale" | "inactive";
    lastPollAgeSeconds: number;
    lastEventAgeSeconds: number;
    lastProcessedLedger: number;
  } {
    if (this.lastPollTimestampMs === 0) {
      return {
        state: "inactive",
        lastPollAgeSeconds: -1,
        lastEventAgeSeconds: -1,
        lastProcessedLedger: 0,
      };
    }
    const now = Date.now();
    const pollAgeMs = now - this.lastPollTimestampMs;

    let state: "connected" | "degraded" | "stale";
    if (pollAgeMs >= STALENESS_STALE_THRESHOLD_MS) {
      state = "stale";
    } else if (pollAgeMs >= STALENESS_DEGRADED_THRESHOLD_MS) {
      state = "degraded";
    } else {
      state = "connected";
    }

    return {
      state,
      lastPollAgeSeconds: pollAgeMs / 1000,
      lastEventAgeSeconds: this.lastEventTimestampMs > 0
        ? (now - this.lastEventTimestampMs) / 1000
        : -1,
      lastProcessedLedger: this.lastProcessedLedger,
    };
  }

  // ─── Event deduplication helpers ─────────────────────────────────────────

  /**
   * Computes a stable discriminator for a Soroban RPC event.
   * Priority:
   * 1. `ev.id` (RPC string identifier, e.g. `<ledger>-<index>`)
   * 2. `ev.eventIndex` (numeric index within ledger/tx)
   * 3. SHA-256 hash of `ev.value` XDR payload
   */
  private getEventDiscriminator(ev: SorobanRpcEvent): string {
    if (ev.id !== undefined && ev.id !== "") {
      return String(ev.id);
    }
    if (ev.eventIndex !== undefined) {
      return `idx:${ev.eventIndex}`;
    }
    if (ev.value) {
      try {
        const xdrBuf = ev.value.toXDR();
        const hash = createHash("sha256").update(xdrBuf).digest("hex").slice(0, 16);
        return `val:${hash}`;
      } catch {
        // Fallback if toXDR fails
      }
    }
    return "";
  }

  /** Build the dedup cache key: `"<kind>:<txHash>[:<discriminator>]"`. */
  private dedupKey(kind: string, txHash: string, discriminator: string = ""): string {
    return discriminator ? `${kind}:${txHash}:${discriminator}` : `${kind}:${txHash}`;
  }

  /**
   * Deterministically order a batch of RPC events by ledger, then event index,
   * then id / txHash.  RPC pages can overlap, arrive out of order, or contain
   * gaps; sorting before dispatch ensures replay never regresses order state.
   */
  private sortEventsDeterministically(events: SorobanRpcEvent[]): SorobanRpcEvent[] {
    return [...events].sort((a, b) => {
      if (a.ledger !== b.ledger) return a.ledger - b.ledger;
      const ai = a.eventIndex ?? Number.MAX_SAFE_INTEGER;
      const bi = b.eventIndex ?? Number.MAX_SAFE_INTEGER;
      if (ai !== bi) return ai - bi;
      const aid = a.id ?? "";
      const bid = b.id ?? "";
      if (aid !== bid) return aid < bid ? -1 : 1;
      if (a.txHash !== b.txHash) return a.txHash < b.txHash ? -1 : 1;
      return 0;
    });
  }

  /** Returns true if this (kind, txHash, discriminator) tuple was already processed in-process. */
  isDuplicate(kind: string, txHash: string, discriminator: string = ""): boolean {
    return this.processedEventKeys.has(this.dedupKey(kind, txHash, discriminator));
  }

  /** Mark (kind, txHash, discriminator) as processed; evicts oldest entry on overflow. */
  private markProcessed(kind: string, txHash: string, discriminator: string = ""): void {
    const key = this.dedupKey(kind, txHash, discriminator);
    if (this.processedEventKeys.has(key)) return;
    if (this.processedEventKeys.size >= DEDUP_CACHE_MAX) {
      const oldest = this.processedEventKeys.keys().next().value;
      if (oldest !== undefined) this.processedEventKeys.delete(oldest);
    }
    this.processedEventKeys.set(key, true);
  }

  // ─── Durable checkpointing ────────────────────────────────────────────────

  /**
   * Load the persisted checkpoint and resume from the last safe point.
   *
   *  - No checkpoint (fresh install, or re-pointed at a new contract): start
   *    just behind the chain tip; the reconciler backfills any older history.
   *  - Clean checkpoint with a cursor: resume the live stream directly from the
   *    cursor — the RPC returns every event after it, including those that
   *    occurred while the coordinator was offline.
   *  - Checkpoint marked for replay, or clean without a cursor: run a bounded
   *    replay of the missed range from the last safe ledger before going live.
   */
  private async bootstrap(contractId: string): Promise<void> {
    const cp = await this.orders.getSorobanCheckpoint(contractId);
    if (!cp) {
      this.log.info(
        { contract: contractId },
        "no Soroban checkpoint found — starting near chain tip"
      );
      return;
    }

    this.lastProcessedLedger = cp.lastSafeLedger;
    listenerCheckpointLedger.set({ chain: "stellar" }, cp.lastSafeLedger);
    this.log.info(
      {
        contract: contractId,
        lastSafeLedger: cp.lastSafeLedger,
        hasCursor: cp.effectiveCursor !== null,
        recoveryMarker: cp.recoveryMarker,
      },
      "resuming Soroban listener from persisted checkpoint"
    );

    if (cp.recoveryMarker !== "clean") {
      // A prior run flagged a gap/stale cursor/restart and did not finish
      // reconciling it (possibly crashed mid-replay). Replay before going live.
      listenerCursorResetsTotal.inc({ chain: "stellar", reason: "restart" });
      this.cursor = undefined;
      await this.runBoundedReplay(contractId, cp.lastSafeLedger, "restart");
      return;
    }

    if (cp.effectiveCursor) {
      // Fast path: continue the live stream straight from the cursor.
      this.cursor = cp.effectiveCursor;
      return;
    }

    if (cp.lastSafeLedger > 0) {
      // Clean, but no cursor to resume from — replay the offline gap so we
      // don't silently skip events that landed since the last safe ledger.
      await this.runBoundedReplay(contractId, cp.lastSafeLedger, "restart");
    }
  }

  /**
   * Persist the current listener position as a durable checkpoint.  Never
   * throws: a persistence failure is counted and logged but must not stall
   * event ingestion (the reconciler remains a safety net).
   */
  private async persistCheckpoint(marker: SorobanRecoveryMarker): Promise<void> {
    if (!this.contractId) return;
    try {
      await this.orders.saveSorobanCheckpoint({
        contractId: this.contractId,
        lastSafeLedger: this.lastProcessedLedger,
        effectiveCursor: this.cursor ?? null,
        recoveryMarker: marker,
      });
      listenerCheckpointPersistTotal.inc({ chain: "stellar", result: "success" });
      listenerCheckpointLedger.set({ chain: "stellar" }, this.lastProcessedLedger);
    } catch (err) {
      listenerCheckpointPersistTotal.inc({ chain: "stellar", result: "failure" });
      this.log.warn(
        { err, contract: this.contractId },
        "Soroban checkpoint persist failed — resume will fall back to the reconciler"
      );
    }
  }

  private async bootstrapAndLoop(contractId: string): Promise<void> {
    try {
      await this.bootstrap(contractId);
    } catch (err) {
      // A bootstrap failure must not prevent the listener from running; fall
      // back to a tip-relative start and let the reconciler backfill.
      this.cursor = undefined;
      this.log.warn(
        { err, contract: contractId },
        "Soroban listener bootstrap failed — starting from chain tip"
      );
    }
    await this.loop(contractId);
  }

  // ─── Bounded replay / recovery ────────────────────────────────────────────

  /**
   * Scan a bounded ledger range from `fromLedger` up to the current chain tip
   * and reconcile every HTLC event through the same idempotent dispatch path
   * used by the live stream.  Adopts the RPC cursor returned by the final page
   * so the listener can continue the live stream seamlessly afterwards.
   *
   * Marks the checkpoint `recovering` for the duration so a crash mid-replay
   * re-runs it on the next start, and `clean` on success.
   */
  private async runBoundedReplay(
    contractId: string,
    fromLedger: number,
    reason: "restart" | "ledger_gap" | "stale_cursor"
  ): Promise<number> {
    const startedAt = Date.now();
    let applied = 0;
    try {
      await this.persistCheckpoint("recovering");

      const latest = await this.server.getLatestLedger();
      const tip = latest.sequence;
      const boundedFrom = Math.max(0, fromLedger, tip - MAX_REPLAY_LEDGERS);
      const window = Math.max(0, tip - boundedFrom);
      listenerReplayWindowLedgers.set({ chain: "stellar" }, window);

      if (fromLedger > 0 && fromLedger < tip - MAX_REPLAY_LEDGERS) {
        this.log.warn(
          { contract: contractId, reason, fromLedger, boundedFrom, tip, MAX_REPLAY_LEDGERS },
          "Soroban replay window exceeds MAX_REPLAY_LEDGERS — some events may be " +
            "permanently missed by the listener; the reconciler will backfill the remainder"
        );
      }

      this.log.info(
        { contract: contractId, reason, fromLedger, boundedFrom, tip, window },
        "Soroban listener starting bounded replay/recovery"
      );

      // Collect every page first so overlapping / out-of-order / gapped pages
      // can be deduplicated and ordered deterministically before dispatch.
      const collected: SorobanRpcEvent[] = [];
      let pageCursor: string | undefined;
      let startLedger: number | undefined = boundedFrom;
      let lastPageCursor: string | undefined;
      do {
        const events = await this.server.getEvents({
          filters: [{ type: "contract", contractIds: [contractId] }],
          startLedger: pageCursor ? undefined : startLedger,
          cursor: pageCursor,
          limit: REPLAY_PAGE_LIMIT,
        });

        for (const ev of events.events) {
          collected.push(ev as unknown as SorobanRpcEvent);
        }

        const nextCursor = events.cursor ?? undefined;
        // A stale node may echo the same cursor back; stop instead of looping.
        if (nextCursor !== undefined && nextCursor === lastPageCursor) {
          this.log.warn(
            { contract: contractId, reason, cursor: nextCursor },
            "Soroban replay page returned a stale cursor — stopping pagination"
          );
          break;
        }
        lastPageCursor = nextCursor;
        pageCursor = nextCursor;
        // Adopt the cursor so the live loop resumes exactly where replay ended.
        if (pageCursor) this.cursor = pageCursor;
        if (events.events.length < REPLAY_PAGE_LIMIT) break;
        startLedger = undefined;
      } while (pageCursor && !this.stopped);

      // Deterministic ordering by ledger, then event index, then id/txHash.
      const ordered = this.sortEventsDeterministically(collected);
      for (const rpcEv of ordered) {
        if (await this.processSorobanEvent(rpcEv, "recovery")) applied++;
        this.lastProcessedLedger = Math.max(this.lastProcessedLedger, rpcEv.ledger);
      }

      // Recovery reconciled the whole window: the safe point is now the tip.
      this.lastProcessedLedger = Math.max(this.lastProcessedLedger, tip);
      await this.persistCheckpoint("clean");

      listenerRecoveryRunsTotal.inc({ chain: "stellar", result: "success" });
      this.log.info(
        { contract: contractId, reason, applied, window, ms: Date.now() - startedAt },
        "Soroban listener replay/recovery complete"
      );
    } catch (err) {
      listenerRecoveryRunsTotal.inc({ chain: "stellar", result: "failure" });
      this.log.warn(
        { err, contract: contractId, reason },
        "Soroban listener replay/recovery failed — will retry on next trigger"
      );
    }
    return applied;
  }

  private async loop(contractId: string): Promise<void> {
    while (!this.stopped) {
      try {
        const startedAt = Date.now();
        const latest = await this.server.getLatestLedger();

        // When we have no cursor, start just behind the chain tip.
        const startLedger =
          this.cursor === undefined ? latest.sequence - 1 : undefined;

        // processedLedger tracks the highest ledger we process this iteration
        // for recordListenerProgress. Seed it from the resolved start point.
        let processedLedger = startLedger ?? this.lastProcessedLedger;

        let events: Awaited<ReturnType<rpc.Server["getEvents"]>>;
        try {
          events = await this.server.getEvents({
            filters: [{ type: "contract", contractIds: [contractId] }],
            startLedger: startLedger,
            cursor: this.cursor,
            limit: 100,
          });
        } catch (rpcErr) {
          // Stale / expired cursor — reset, flag the checkpoint, and recover the
          // missed range by replaying from the last safe ledger.
          this.log.warn({ err: rpcErr }, "Soroban cursor reset due to error");
          this.cursor = undefined;
          listenerCursorResetsTotal.inc({ chain: "stellar", reason: "stale_cursor" });
          await this.orders
            .markSorobanRecovery(contractId, "pending_replay")
            .catch(() => {});
          await this.runBoundedReplay(contractId, this.lastProcessedLedger, "stale_cursor");
          await new Promise((r) => setTimeout(r, this.cfg.pollIntervalMs));
          continue;
        }

        let gapDetected = false;
        // Order the page deterministically by ledger and event index so
        // overlapping / out-of-order page contents cannot regress order state.
        const pageEvents = this.sortEventsDeterministically(
          events.events.map((ev) => ev as unknown as SorobanRpcEvent)
        );
        for (const ev of pageEvents) {
          // ── Guard 1: out-of-order event ──────────────────────────────────
          // Stellar consensus is BFT-finalized — out-of-order delivery is a
          // node-level inconsistency, not a chain reorg.  Skip and count.
          if (ev.ledger < this.lastProcessedLedger) {
            sorobanOutOfOrderEventsTotal.inc({ chain: "stellar" });
            this.log.warn(
              {
                evLedger: ev.ledger,
                lastProcessedLedger: this.lastProcessedLedger,
              },
              "Soroban event out of order — possible node inconsistency (BFT finality rules out chain reorg)"
            );
            continue;
          }

          // ── Guard 2: ledger gap ───────────────────────────────────────────
          if (
            this.lastProcessedLedger > 0 &&
            ev.ledger > this.lastProcessedLedger + MAX_LEDGER_GAP
          ) {
            this.log.warn(
              {
                evLedger: ev.ledger,
                lastProcessedLedger: this.lastProcessedLedger,
                MAX_LEDGER_GAP,
              },
              "Soroban ledger gap detected — replaying missed range from last safe ledger"
            );
            this.cursor = undefined;
            listenerCursorResetsTotal.inc({ chain: "stellar", reason: "ledger_gap" });
            gapDetected = true;
            break;
          }

          processedLedger = Math.max(processedLedger, ev.ledger);
          this.lastProcessedLedger = Math.max(
            this.lastProcessedLedger,
            ev.ledger
          );

          await this.processSorobanEvent(ev, "live");
        }

        recordListenerProgress("soroban", processedLedger, latest.sequence);
        observeListenerEventProcessing("soroban", "poll", startedAt);

        // ── Staleness metrics ─────────────────────────────────────────────
        this.lastPollTimestampMs = Date.now();
        sorobanListenerLastPollTimestampSeconds.set(
          { chain: "stellar" },
          this.lastPollTimestampMs / 1000
        );
        if (this.lastEventTimestampMs > 0) {
          sorobanListenerEventAgeSeconds.set(
            { chain: "stellar" },
            (Date.now() - this.lastEventTimestampMs) / 1000
          );
        }
        const stalenessInfo = this.getStalenessInfo();
        for (const s of ["connected", "degraded", "stale", "inactive"] as const) {
          sorobanListenerStalenessState.set(
            { chain: "stellar", state: s },
            stalenessInfo.state === s ? 1 : 0
          );
        }

        if (gapDetected) {
          await this.orders
            .markSorobanRecovery(contractId, "pending_replay")
            .catch(() => {});
          await this.runBoundedReplay(contractId, this.lastProcessedLedger, "ledger_gap");
          await new Promise((r) => setTimeout(r, this.cfg.pollIntervalMs));
          continue;
        }

        // Adopt the RPC cursor so subsequent polls (and the persisted
        // checkpoint's effective cursor) continue exactly from here.  The gap
        // guard clears this.cursor and `continue`s above, so we never reach
        // this line with a cursor that should have been reset.
        if (events.cursor) {
          this.cursor = events.cursor;
        }

        // Persist the durable checkpoint so the next restart resumes here.
        await this.persistCheckpoint("clean");
      } catch (err) {
        this.log.warn({ err }, "Soroban poll failed");
      }
      await new Promise((r) => setTimeout(r, this.cfg.pollIntervalMs));
    }
  }

  /**
   * Record that a mutation was applied: update the event age timestamp and,
   * on the replay/recovery path, increment the recovery-events metric.
   */
  private onApplied(path: WorkflowPath, mutation: WorkflowMutation): void {
    this.lastEventTimestampMs = Date.now();
    if (path !== "live") {
      listenerReplayEventsTotal.inc({ chain: "stellar", mutation });
    }
  }

  /**
   * Decode a single Soroban contract event via the shared
   * {@link decodeHtlcEvent} utility and dispatch to the appropriate
   * OrderService method.
   *
   * `path` distinguishes the live poll stream (`"live"`) from the bounded
   * replay/recovery scan (`"recovery"`); it feeds the {@link decideDispatch}
   * priority policy so a replayed event never overrides a live one and never
   * re-applies an already-recorded transition.
   *
   * A {@link MalformedEventError} is treated as an operational failure:
   * it is counted, logged at warn level, and skipped — it does NOT mutate
   * order state.  Unknown/governance topics (null) are silently skipped.
   *
   * Duplicate events (same kind + txHash already processed in this session)
   * are dropped before any DB interaction.
   *
   * @returns `true` when a state transition was applied, `false` otherwise.
   */
  private async processSorobanEvent(
    ev: SorobanRpcEvent,
    path: WorkflowPath = "live"
  ): Promise<boolean> {
    return runWithContext(
      {
        requestId: randomUUID(),
        correlationId: ev.txHash,
        operationClass: path === "recovery" ? "order.lock" : "order.lock",
      },
      () => this._processSorobanEventInternal(ev, path)
    );
  }

  private async _processSorobanEventInternal(
    ev: SorobanRpcEvent,
    path: WorkflowPath = "live"
  ): Promise<boolean> {
    // ── Ledger metadata validation ────────────────────────────────────────
    // The RPC delivers `ledger` as a raw Number.  A malformed or adversarial
    // response can produce NaN, ±Infinity, or a value above MAX_SAFE_INTEGER.
    // Any of those would silently corrupt the cursor (NaN comparisons always
    // return false, unsafe integers lose precision).  Reject the event before
    // it can advance the cursor or reach persistence.
    if (!Number.isFinite(ev.ledger) || !Number.isSafeInteger(ev.ledger) || ev.ledger < 0) {
      sorobanDecodeErrors.inc({ reason: "invalid_ledger_metadata" });
      this.log.warn(
        { ledger: ev.ledger, txHash: ev.txHash, path },
        "Soroban event has invalid ledger metadata (NaN, Infinity, or unsafe integer) — rejecting without dispatch"
      );
      return false;
    }

    const result = decodeHtlcEvent(ev.topic, ev.value);

    // ── Malformed payload ─────────────────────────────────────────────────
    if (isMalformedEvent(result)) {
      sorobanDecodeErrors.inc({ reason: result.reason });
      this.log.warn(
        {
          ledger: ev.ledger,
          txHash: ev.txHash,
          kind: result.kind,
          reason: result.reason,
          detail: result.detail,
        },
        "Soroban event payload malformed — skipping without mutating order state"
      );
      return false;
    }

    // ── Unknown / governance topic ────────────────────────────────────────
    if (result === null) {
      this.log.debug(
        { ledger: ev.ledger, txHash: ev.txHash },
        "Soroban event with unknown topic — skipping"
      );
      return false;
    }

    const decoded: DecodedHtlcEvent = result;
    const discriminator = this.getEventDiscriminator(ev);

    // ── In-process deduplication ──────────────────────────────────────────
    if (this.isDuplicate(decoded.kind, ev.txHash, discriminator)) {
      this.log.debug(
        { kind: decoded.kind, txHash: ev.txHash, ledger: ev.ledger, path, discriminator },
        "Soroban event duplicate skipped (in-process cache)"
      );
      return false;
    }

    this.log.info(
      { kind: decoded.kind, schemaVersion: decoded.schemaVersion, ledger: ev.ledger, txHash: ev.txHash, path, discriminator },
      "Soroban HTLC event decoded"
    );

    // ── created ────────────────────────────────────────────────────────────
    if (decoded.kind === "created") {
      try {
        const order = await this.orders.findByHashlock(`0x${decoded.hashlock}`);
        if (!order) {
          this.log.info(
            {
              hashlock: decoded.hashlock,
              orderId: decoded.orderId.toString(),
            },
            "Soroban created event: no matching announced order — skipping"
          );
          return false;
        }
        const decision = decideDispatch({
          path,
          mutation: "src_lock",
          incomingSequence: ev.ledger,
          existingSequence: order.srcLockBlock,
          alreadyApplied: order.srcOrderId !== null,
        });
        workflowDispatchDecisions.inc({
          path,
          mutation: "src_lock",
          outcome: decision.reason,
        });
        if (!decision.shouldApply) return false;
        await this.orders.recordSrcLock({
          actor: "soroban_listener",
          publicId: order.publicId,
          orderId: decoded.orderId.toString(),
          txHash: ev.txHash,
          blockNumber: ev.ledger,
          timelock: decoded.timelock,
          observedAtMs: Date.now(),
        });
        this.log.info({
          audit: "src_lock",
          chain: "stellar",
          publicId: order.publicId,
          sorobanOrderId: decoded.orderId.toString(),
          hashlockPresent: decoded.hashlock.length > 0,
          timelock: decoded.timelock,
          outcome: "src_locked",
          ledger: ev.ledger,
          txHash: ev.txHash,
          path,
        }, "Soroban order source-locked — settlement trace");
        this.markProcessed(decoded.kind, ev.txHash, discriminator);
        this.onApplied(path, "src_lock");
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("cannot record") && !msg.includes("duplicate")) {
          this.log.warn(
            { err, hashlock: decoded.hashlock },
            "Soroban created event processing error"
          );
        }
      }
      return false;
    }

    // ── claimed ────────────────────────────────────────────────────────────
    if (decoded.kind === "claimed") {
      try {
        const order = await this.orders.findBySrcOrderId(
          "stellar",
          decoded.orderId.toString()
        );
        if (!order) {
          const byHash = await this.orders.findByHashlock(`0x${decoded.hashlock}`);
          if (!byHash) {
            this.log.info(
              {
                orderId: decoded.orderId.toString(),
                hashlock: decoded.hashlock,
              },
              "Soroban claimed event: order not found — skipping"
            );
            return false;
          }
          const decision = decideDispatch({
            path,
            mutation: "secret_reveal",
            incomingSequence: ev.ledger,
            existingSequence: null,
            alreadyApplied: byHash.preimage !== null,
          });
          workflowDispatchDecisions.inc({
            path,
            mutation: "secret_reveal",
            outcome: decision.reason,
          });
          if (!decision.shouldApply) return false;
          await this.orders.recordSecret(
            byHash.publicId,
            decoded.preimage,
            ev.txHash,
            null,
            "soroban_listener"
          );
          this.log.info({
            audit: "settle",
            chain: "stellar",
            publicId: byHash.publicId,
            sorobanOrderId: decoded.orderId.toString(),
            hashlockPresent: decoded.hashlock.length > 0,
            outcome: "settled",
            ledger: ev.ledger,
            txHash: ev.txHash,
            path,
          }, "Soroban order settled — settlement trace");
          this.markProcessed(decoded.kind, ev.txHash, discriminator);
          this.onApplied(path, "secret_reveal");
          return true;
        }
        const decision = decideDispatch({
          path,
          mutation: "secret_reveal",
          incomingSequence: ev.ledger,
          existingSequence: null,
          alreadyApplied: order.preimage !== null,
        });
        workflowDispatchDecisions.inc({
          path,
          mutation: "secret_reveal",
          outcome: decision.reason,
        });
        if (!decision.shouldApply) return false;
        await this.orders.recordSecret(
          order.publicId,
          decoded.preimage,
          ev.txHash,
          null,
          "soroban_listener"
        );
        this.log.info({
          audit: "settle",
          chain: "stellar",
          publicId: order.publicId,
          sorobanOrderId: decoded.orderId.toString(),
          hashlockPresent: decoded.hashlock.length > 0,
          outcome: "settled",
          ledger: ev.ledger,
          txHash: ev.txHash,
          path,
        }, "Soroban order settled — settlement trace");
        this.markProcessed(decoded.kind, ev.txHash, discriminator);
        this.onApplied(path, "secret_reveal");
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("cannot record") && !msg.includes("duplicate")) {
          this.log.warn(
            { err, orderId: decoded.orderId.toString() },
            "Soroban claimed event processing error"
          );
        }
      }
      return false;
    }

    // ── refunded ───────────────────────────────────────────────────────────
    if (decoded.kind === "refunded") {
      try {
        const order = await this.orders.findBySrcOrderId(
          "stellar",
          decoded.orderId.toString()
        );
        if (!order) {
          const byHash = await this.orders.findByHashlock(`0x${decoded.hashlock}`);
          if (!byHash) {
            this.log.info(
              {
                orderId: decoded.orderId.toString(),
                hashlock: decoded.hashlock,
              },
              "Soroban refunded event: order not found — skipping"
            );
            return false;
          }
          const decision = decideDispatch({
            path,
            mutation: "refund",
            incomingSequence: ev.ledger,
            existingSequence: byHash.srcLockBlock,
            alreadyApplied: byHash.status === "refunded" || byHash.status === "completed",
          });
          workflowDispatchDecisions.inc({
            path,
            mutation: "refund",
            outcome: decision.reason,
          });
          if (!decision.shouldApply) return false;
          await this.orders.markStatus(byHash.publicId, "refunded");
          this.log.info({
            audit: "refund",
            chain: "stellar",
            publicId: byHash.publicId,
            sorobanOrderId: decoded.orderId.toString(),
            hashlockPresent: decoded.hashlock.length > 0,
            timelockExpired: true,
            outcome: "refunded",
            ledger: ev.ledger,
            txHash: ev.txHash,
            path,
          }, "Soroban order refunded — settlement trace");
          this.markProcessed(decoded.kind, ev.txHash, discriminator);
          this.onApplied(path, "refund");
          return true;
        }
        const decision = decideDispatch({
          path,
          mutation: "refund",
          incomingSequence: ev.ledger,
          existingSequence: order.srcLockBlock,
          alreadyApplied: order.status === "refunded" || order.status === "completed",
        });
        workflowDispatchDecisions.inc({
          path,
          mutation: "refund",
          outcome: decision.reason,
        });
        if (!decision.shouldApply) return false;
        await this.orders.markStatus(order.publicId, "refunded");
        this.log.info({
          audit: "refund",
          chain: "stellar",
          publicId: order.publicId,
          sorobanOrderId: decoded.orderId.toString(),
          hashlockPresent: decoded.hashlock.length > 0,
          timelockExpired: true,
          outcome: "refunded",
          ledger: ev.ledger,
          txHash: ev.txHash,
          path,
        }, "Soroban order refunded — settlement trace");
        this.markProcessed(decoded.kind, ev.txHash, discriminator);
        this.onApplied(path, "refund");
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("cannot transition") && !msg.includes("duplicate")) {
          this.log.warn(
            { err, orderId: decoded.orderId.toString() },
            "Soroban refunded event processing error"
          );
        }
      }
      return false;
    }

    return false;
  }
}
import { Connection, PublicKey } from "@solana/web3.js";
import type { Logger } from "pino";
import type { CoordinatorConfig } from "../config.js";
import type { OrderService } from "../services/order-service.js";
import {
  observeListenerEventProcessing,
  recordListenerProgress,
  workflowDispatchDecisions,
} from "../metrics.js";
import { isSolanaPlaceholder } from "../config.js";
import { decideDispatch } from "../services/workflow-priority-policy.js";

/**
 * Confirmation level constants for Solana commitment model.
 * - processed: seen by the node, not yet voted on (highest risk of fork)
 * - confirmed:  voted on by supermajority, very likely final (~0.5s)
 * - finalized:  max lockout reached, irreversible (~12s)
 */
export const CONFIRMATION_LEVELS = ["processed", "confirmed", "finalized"] as const;
export type ConfirmationLevel = (typeof CONFIRMATION_LEVELS)[number];

/**
 * Number of slots behind the current finalized slot before a transaction
 * in `pendingSlots` is considered sufficiently finalized and safe to process.
 * Solana's supermajority vote lockout reaches max after ~32 slots.
 */
export const FINALIZATION_SLOTS = 32;

/**
 * Slot regression threshold: if the newly observed confirmed slot has
 * fallen more than this many slots below the previous observed slot,
 * we treat it as evidence of a fork/reorg and roll back affected orders.
 */
const REGRESSION_THRESHOLD = 5;

/**
 * Maximum age (in slots relative to the finalized slot) for entries to
 * stay in `pendingSlots`. Older entries are pruned to bound memory growth.
 */
const PENDING_SLOTS_MAX_AGE = 200;

/**
 * Maximum number of processed signature keys in the in-process dedup cache.
 * Bounded to avoid unbounded memory growth in long-running processes.
 */
const DEDUP_CACHE_MAX = 10_000;

/**
 * Polls the Solana RPC for HTLC program logs and feeds order events into
 * the OrderService with full reorg/fork awareness.
 *
 * Reorg safety model
 * ------------------
 * Solana validators produce forks: a confirmed slot can be reverted if the
 * supermajority never votes it to max lockout.  We guard against this with
 * a two-stage pipeline:
 *
 *   1. Fetch new signatures at the `confirmed` commitment level and queue
 *      them in `pendingSlots` (slot → [{sig, logs}]).
 *   2. Only drain (process) entries whose slot has reached
 *      `finalizedSlot - FINALIZATION_SLOTS`.  Transactions in those slots
 *      are irreversible.
 *   3. On each poll compare the new confirmed slot to the previous one.
 *      If it regressed by more than REGRESSION_THRESHOLD we know a fork
 *      occurred: we drop pending entries in the regressed range and roll
 *      back any already-processed orders whose `srcLockBlock` falls in
 *      that range.
 *
 * Mirrors the pattern of EthereumListener / SorobanListener.
 */
export class SolanaListener {
  private readonly connection: Connection;
  private readonly log: Logger;
  private stopped = false;

  /** Last confirmed slot we observed — used to detect regressions. */
  private lastSlot = 0;

  /**
   * Confirmation queue: slot number → array of {sig, logs} objects seen at
   * `confirmed` commitment but not yet finalized.
   */
  private readonly pendingSlots: Map<number, Array<{ sig: string; logs: string[] }>> =
    new Map();

  /**
   * Index of already-processed orders keyed by the Solana slot in which
   * they were recorded.  Used to roll back src locks when a slot regresses.
   * slot → [publicId, ...]
   */
  private readonly processedBySlot: Map<number, string[]> = new Map();

  /**
   * In-process event deduplication cache.
   * Key: transaction signature (unique per on-chain transaction).
   * Bounded at DEDUP_CACHE_MAX entries; oldest evicted on overflow.
   */
  private readonly processedSigs = new Map<string, true>();

  constructor(
    private readonly cfg: CoordinatorConfig,
    private readonly orders: OrderService,
    log: Logger
  ) {
    this.log = log.child({ component: "SolanaListener" });
    this.connection = new Connection(cfg.solana.rpcUrl, cfg.solana.commitment);
  }

  start(): void {
    if (isSolanaPlaceholder(this.cfg.solana.programId)) {
      this.log.warn(
        { programId: this.cfg.solana.programId },
        "SOLANA_HTLC_PROGRAM is a placeholder — Solana listener disabled"
      );
      return;
    }
    this.log.info({ program: this.cfg.solana.programId }, "Solana listener starting");
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
  }

  /** Returns the number of slot buckets currently waiting for finalization. */
  getPendingSlotCount(): number {
    return this.pendingSlots.size;
  }

  // ---------------------------------------------------------------------------
  // Main poll loop
  // ---------------------------------------------------------------------------

  private async loop(): Promise<void> {
    const programPk = new PublicKey(this.cfg.solana.programId);

    while (!this.stopped) {
      try {
        await this.poll(programPk);
      } catch (err) {
        this.log.warn({ err }, "Solana poll failed");
      }

      await new Promise<void>((r) => setTimeout(r, this.cfg.pollIntervalMs));
    }
  }

  private async poll(programPk: PublicKey): Promise<void> {
    const startedAt = Date.now();

    // --- Step a: fetch both commitment levels to measure the gap -----------
    const [finalizedSlot, confirmedSlot] = await Promise.all([
      this.connection.getSlot("finalized"),
      this.connection.getSlot("confirmed"),
    ]);

    // --- Step b: detect slot regression ------------------------------------
    if (this.lastSlot > 0 && confirmedSlot < this.lastSlot - REGRESSION_THRESHOLD) {
      this.log.warn(
        { confirmedSlot, lastSlot: this.lastSlot, finalizedSlot },
        "Solana slot regression detected"
      );
      await this.handleRegression(confirmedSlot);
    }

    // --- Step c: fetch new signatures at `confirmed` and queue them --------
    const sigs = await this.connection.getSignaturesForAddress(programPk, {
      limit: 50,
    });

    for (const sigInfo of sigs) {
      // Skip anything we have already seen or that reports an on-chain error.
      if (sigInfo.slot <= this.lastSlot) continue;
      if (sigInfo.err) continue;

      let logs: string[] = [];
      try {
        const tx = await this.connection.getParsedTransaction(sigInfo.signature, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        });
        if (!tx?.meta?.logMessages) continue;
        logs = tx.meta.logMessages;
      } catch (txErr) {
        this.log.warn({ sig: sigInfo.signature, err: txErr }, "failed to fetch tx");
        continue;
      }

      // Queue under the transaction's actual slot.
      const slot = sigInfo.slot;
      if (!this.pendingSlots.has(slot)) {
        this.pendingSlots.set(slot, []);
      }
      this.pendingSlots.get(slot)!.push({ sig: sigInfo.signature, logs });
    }

    // Update lastSlot to the highest slot seen across all returned sigs.
    if (sigs.length > 0) {
      this.lastSlot = Math.max(this.lastSlot, ...sigs.map((s) => s.slot));
    } else if (this.lastSlot === 0) {
      // First poll with no events yet — anchor to current confirmed slot.
      this.lastSlot = confirmedSlot;
    }

    // --- Step d: drain finalized slots from the pending queue --------------
    const drainBefore = finalizedSlot - FINALIZATION_SLOTS;
    for (const [slot, txList] of this.pendingSlots) {
      if (slot > drainBefore) continue; // not finalized yet

      for (const { sig, logs } of txList) {
        this.handleLogs(sig, logs, slot);
      }
      this.pendingSlots.delete(slot);
    }

    // --- Step e: prune entries too old to ever be useful -------------------
    const pruneOlderThan = finalizedSlot - PENDING_SLOTS_MAX_AGE;
    for (const slot of this.pendingSlots.keys()) {
      if (slot < pruneOlderThan) {
        this.log.debug({ slot, pruneOlderThan }, "pruning stale pending slot");
        this.pendingSlots.delete(slot);
      }
    }

    // Also prune processedBySlot entries that are far behind finalized.
    for (const slot of this.processedBySlot.keys()) {
      if (slot < pruneOlderThan) {
        this.processedBySlot.delete(slot);
      }
    }

    recordListenerProgress("solana", this.lastSlot, confirmedSlot);
    observeListenerEventProcessing("solana", "poll", startedAt);
  }

  // ---------------------------------------------------------------------------
  // Event deduplication helpers
  // ---------------------------------------------------------------------------

  /** Returns true if this signature was already processed in-process. */
  isDuplicate(sig: string): boolean {
    return this.processedSigs.has(sig);
  }

  /** Mark a signature as processed; evicts oldest on overflow. */
  private markSigProcessed(sig: string): void {
    if (this.processedSigs.has(sig)) return;
    if (this.processedSigs.size >= DEDUP_CACHE_MAX) {
      const oldest = this.processedSigs.keys().next().value;
      if (oldest !== undefined) this.processedSigs.delete(oldest);
    }
    this.processedSigs.set(sig, true);
  }

  // ---------------------------------------------------------------------------
  // Reorg / fork handling
  // ---------------------------------------------------------------------------

  /**
   * Called when the confirmed slot regresses below `lastSlot - REGRESSION_THRESHOLD`.
   *
   * Actions:
   *  1. Remove pending (unprocessed) transactions in the regressed slot range
   *     from `pendingSlots` — they may have been on a fork that was abandoned.
   *  2. Roll back any orders that were already processed (srcLock recorded)
   *     whose `srcLockBlock` falls in the regressed range.
   *
   * @param newConfirmedSlot  The newly observed (lower) confirmed slot.
   */
  private async handleRegression(newConfirmedSlot: number): Promise<void> {
    const regressionStart = newConfirmedSlot + 1; // slots above newConfirmedSlot may be forked
    const regressionEnd = this.lastSlot;

    // 1. Drop pending transactions in the regressed range — they may not exist
    //    on the canonical fork.
    let droppedPending = 0;
    for (let slot = regressionStart; slot <= regressionEnd; slot++) {
      if (this.pendingSlots.has(slot)) {
        droppedPending += this.pendingSlots.get(slot)!.length;
        this.pendingSlots.delete(slot);
      }
    }
    if (droppedPending > 0) {
      this.log.warn(
        { regressionStart, regressionEnd, droppedPending },
        "dropped pending transactions in regressed slot range"
      );
    }

    // 2. Roll back already-processed orders whose srcLockBlock is in the range.
    for (let slot = regressionStart; slot <= regressionEnd; slot++) {
      const publicIds = this.processedBySlot.get(slot);
      if (!publicIds || publicIds.length === 0) continue;

      for (const publicId of publicIds) {
        try {
          await this.orders.rollbackSrcLock(publicId);
          this.log.warn(
            { publicId, slot, regressionStart, regressionEnd },
            "rolled back src lock due to Solana slot regression"
          );
        } catch (err) {
          this.log.warn({ err, publicId, slot }, "could not rollback src lock for regressed slot");
        }
      }
      this.processedBySlot.delete(slot);
    }

    // Reset lastSlot to the new confirmed slot so future regression checks
    // use the correct baseline.
    this.lastSlot = newConfirmedSlot;
  }

  // ---------------------------------------------------------------------------
  // Log parsing (unchanged from original implementation)
  // ---------------------------------------------------------------------------

  /**
   * Parse Anchor program log lines and forward recognised events to OrderService.
   * Anchor emits: `Program log: Instruction: <name>` and data lines.
   *
   * Expected log format (base64-encoded Anchor event data):
   *   Program log: {"hashlock":"0x...","orderId":"...","timelock":...}
   *
   * Until the Anchor IDL is finalised, we extract JSON payloads carried
   * in "Program data:" lines - the Anchor event discriminator prefix is
   * stripped so any shape of payload is accepted as long as it contains
   * the fields we need.
   */
  private handleLogs(sig: string, logs: string[], slot?: number): void {
    runWithContext(
      {
        requestId: randomUUID(),
        correlationId: sig,
        operationClass: "order.lock",
      },
      () => this._handleLogsInternal(sig, logs, slot)
    );
  }

  private _handleLogsInternal(sig: string, logs: string[], slot?: number): void {
    // ── In-process deduplication ────────────────────────────────────────────
    // If we have already processed this signature in the current process
    // lifetime, skip without touching the DB.
    if (this.isDuplicate(sig)) {
      this.log.debug({ sig }, "Solana event duplicate skipped (in-process cache)");
      return;
    }

    let eventType: string | null = null;
    const payload: Record<string, unknown> = {};

    for (const line of logs) {
      if (line.includes("OrderCreated"))  { eventType = "OrderCreated"; }
      if (line.includes("OrderClaimed"))  { eventType = "OrderClaimed"; }
      if (line.includes("OrderRefunded")) { eventType = "OrderRefunded"; }

      // Try to pick up a JSON payload from any log line (Anchor emits them as
      // "Program log: {.}" or "Program data: {.}").
      const jsonMatch = line.match(/\{.*\}/);
      if (jsonMatch) {
        try {
          Object.assign(payload, JSON.parse(jsonMatch[0]));
        } catch { /* not JSON - skip */ }
      }
    }

    if (!eventType) return;

    this.log.info({ sig, event: eventType, payload }, "Solana HTLC event");

    if (eventType === "OrderCreated") {
      const hashlock = payload.hashlock as string | undefined;
      const orderId  = payload.orderId  as string | undefined;
      const timelock = payload.timelock as number | undefined;

      if (!hashlock || !orderId || timelock === null || timelock === undefined) {
        this.log.warn({ sig, payload }, "OrderCreated missing required fields - cannot record src lock");
        return;
      }

      const effectiveSlot = slot ?? this.lastSlot;

      void (async () => {
        try {
          const order = await this.orders.findByHashlock(hashlock);
          if (!order) {
            this.log.info({ hashlock, orderId }, "Solana order observed without local announce");
            return;
          }
          const decision = decideDispatch({
            path: "live",
            mutation: "src_lock",
            incomingSequence: effectiveSlot,
            existingSequence: order.srcLockBlock,
            alreadyApplied: order.srcOrderId !== null,
          });
          workflowDispatchDecisions.inc({
            path: "live",
            mutation: "src_lock",
            outcome: decision.reason,
          });
          if (!decision.shouldApply) return;
          await this.orders.recordSrcLock({
            publicId: order.publicId,
            orderId,
            txHash: sig,
            blockNumber: effectiveSlot,
            timelock,
            observedAtMs: Date.now(),
          });
          this.markSigProcessed(sig);

          // Track the processed order under its slot for regression rollback.
          if (!this.processedBySlot.has(effectiveSlot)) {
            this.processedBySlot.set(effectiveSlot, []);
          }
          this.processedBySlot.get(effectiveSlot)!.push(order.publicId);
        } catch (err) {
          this.log.warn({ err, hashlock }, "could not record Solana src lock");
        }
      })();
    }

    if (eventType === "OrderClaimed") {
      const preimage = payload.preimage as string | undefined;
      const orderId  = payload.orderId  as string | undefined;
      if (preimage && orderId) {
        void (async () => {
          try {
            const order = await this.orders.findBySrcOrderId("solana", orderId);
            if (order) {
              const decision = decideDispatch({
                path: "live",
                mutation: "secret_reveal",
                incomingSequence: slot ?? null,
                existingSequence: null,
                alreadyApplied: order.preimage !== null,
              });
              workflowDispatchDecisions.inc({
                path: "live",
                mutation: "secret_reveal",
                outcome: decision.reason,
              });
              if (!decision.shouldApply) return;
              await this.orders.recordSecret(order.publicId, preimage, sig);
              this.markSigProcessed(sig);
            }
          } catch (err) {
            this.log.warn({ err, orderId }, "could not record Solana secret");
          }
        })();
      }
    }

    if (eventType === "OrderRefunded") {
      const orderId = payload.orderId as string | undefined;
      if (orderId) {
        void (async () => {
          try {
            const order = await this.orders.findBySrcOrderId("solana", orderId);
            if (order) {
              const decision = decideDispatch({
                path: "live",
                mutation: "refund",
                incomingSequence: slot ?? null,
                existingSequence: order.srcLockBlock,
                alreadyApplied: order.status === "refunded" || order.status === "completed",
              });
              workflowDispatchDecisions.inc({
                path: "live",
                mutation: "refund",
                outcome: decision.reason,
              });
              if (!decision.shouldApply) return;
              await this.orders.markStatus(order.publicId, "refunded");
              this.markSigProcessed(sig);
            }
          } catch (err) {
            this.log.warn({ err, orderId }, "could not mark Solana order refunded");
          }
        })();
      }
    }
  }
}
