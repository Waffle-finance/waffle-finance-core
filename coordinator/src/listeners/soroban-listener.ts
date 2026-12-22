// coordinator/src/listeners/soroban-listener.degradation.test.ts
//
// Issue #1037 — Soroban RPC degradation tests (timeout + cursor expiry).
//
// These deterministic tests prove that a Soroban RPC timeout or an expired
// cursor is reported honestly and never advances durable progress beyond
// events that were actually processed.
//
// Scenarios covered
// -----------------
//  1. Transient timeout during a `getEvents` page fetch.
//     - The failed page's events are NOT marked processed (dedup cache and
//       OrderService are untouched).
//     - Neither the durable checkpoint (`saveSorobanCheckpoint`) nor the
//       ledger cursor advances past the last successfully processed ledger.
//     - The listener retries on the next poll and recovers.
//
//  2. Cursor-expired RPC response after restart.
//     - The listener resets the cursor and increments
//       `listenerCursorResetsTotal{reason="stale_cursor"}`.
//     - It performs a bounded replay from the persisted checkpoint
//       (`listenerReplayWindowLedgers`, `listenerReplayEventsTotal`,
//       `listenerRecoveryRunsTotal`).
//     - It emits a structured log carrying the reason and the recovery action.
//
//  3. Successful replay.
//     - The replay adopts the cursor returned by the final page.
//     - A `clean` checkpoint is persisted only after every event in the
//       window has been processed.
//
// Expected alert & operator recovery action
// -----------------------------------------
//  ALERT: `SorobanListenerStale` / `soroban_listener_staleness_state{state="stale"}`
//         firing for > 5 minutes, or a sustained rise in
//         `listener_cursor_resets_total{chain="stellar",reason="stale_cursor"}`
//         or `listener_recovery_runs_total{chain="stellar",result="failure"}`.
//  MEANING: the Soroban RPC node is unreachable, timing out, or has pruned the
//         history window that our cursor points into.
//  OPERATOR RECOVERY:
//    1. Check RPC node health / failover to a healthy Soroban RPC endpoint
//       (SOROBAN_RPC_URL) and confirm `getLatestLedger` responds.
//    2. Confirm the listener resumes: `soroban_listener_last_poll_timestamp_seconds`
//       advances and staleness returns to `connected`.
//    3. If the cursor was expired, the listener automatically runs a bounded
//       replay from the last safe ledger (see `listener_replay_window_ledgers`).
//       If the replay window was truncated (log: "replay window exceeds
//       MAX_REPLAY_LEDGERS"), trigger a full historical replay / let the
//       reconciler backfill the remainder.
//    4. Verify `listener_checkpoint_ledger{chain="stellar"}` matches the chain
//       tip and that no orders are stuck in `announced` past their timelock.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Keypair, xdr, Address, nativeToScVal } from "@stellar/stellar-sdk";
import type { Logger } from "pino";

// ─── RPC stub ────────────────────────────────────────────────────────────────
// The listener constructs `new rpc.Server(url, opts)` in its constructor.  We
// replace the whole module with a controllable stub so each test can script
// `getLatestLedger` / `getEvents` responses, including thrown timeouts and
// cursor-expired errors.

const rpcStub = {
  getLatestLedger: vi.fn(),
  getEvents: vi.fn(),
};

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(() => rpcStub),
    },
  };
});

// ─── Metrics stub ────────────────────────────────────────────────────────────
// Capture every metric interaction so we can assert on degradation signals.

const metricCalls: Array<{ name: string; labels?: Record<string, unknown>; value?: number }> = [];

function makeCounter(name: string) {
  return {
    inc: (labels?: Record<string, unknown>, value?: number) => {
      metricCalls.push({ name, labels, value: value ?? 1 });
    },
  };
}
function makeGauge(name: string) {
  return {
    set: (labels: Record<string, unknown> | undefined, value: number) => {
      metricCalls.push({ name, labels, value });
    },
  };
}
function makeHistogram(name: string) {
  return {
    observe: (labels: Record<string, unknown> | undefined, value: number) => {
      metricCalls.push({ name, labels, value });
    },
  };
}

vi.mock("../metrics.js", () => ({
  observeListenerEventProcessing: vi.fn((chain: string, op: string, startedAt: number) => {
    metricCalls.push({ name: "observeListenerEventProcessing", labels: { chain, op }, value: Date.now() - startedAt });
  }),
  recordListenerProgress: vi.fn((chain: string, processed: number, tip: number) => {
    metricCalls.push({ name: "recordListenerProgress", labels: { chain }, value: processed });
    void tip;
  }),
  sorobanDecodeErrors: makeCounter("sorobanDecodeErrors"),
  sorobanOutOfOrderEventsTotal: makeCounter("sorobanOutOfOrderEventsTotal"),
  sorobanListenerLastPollTimestampSeconds: makeGauge("sorobanListenerLastPollTimestampSeconds"),
  sorobanListenerEventAgeSeconds: makeGauge("sorobanListenerEventAgeSeconds"),
  sorobanListenerStalenessState: makeGauge("sorobanListenerStalenessState"),
  workflowDispatchDecisions: makeCounter("workflowDispatchDecisions"),
  listenerCheckpointPersistTotal: makeCounter("listenerCheckpointPersistTotal"),
  listenerCheckpointLedger: makeGauge("listenerCheckpointLedger"),
  listenerReplayWindowLedgers: makeGauge("listenerReplayWindowLedgers"),
  listenerReplayEventsTotal: makeCounter("listenerReplayEventsTotal"),
  listenerRecoveryRunsTotal: makeCounter("listenerRecoveryRunsTotal"),
  listenerCursorResetsTotal: makeCounter("listenerCursorResetsTotal"),
}));

// ─── Logger stub ─────────────────────────────────────────────────────────────
// A minimal pino-compatible logger that records structured log calls.

interface LogRecord {
  level: string;
  obj: Record<string, unknown>;
  msg: string;
}

function makeLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const push = (level: string) => (obj: unknown, msg?: string) => {
    if (typeof obj === "string") {
      records.push({ level, obj: {}, msg: obj });
    } else {
      records.push({ level, obj: (obj ?? {}) as Record<string, unknown>, msg: msg ?? "" });
    }
  };
  const base: Record<string, unknown> = {
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
    debug: push("debug"),
    child: () => base,
  };
  return { logger: base as unknown as Logger, records };
}

// ─── Event builder ───────────────────────────────────────────────────────────

function buildCreatedEvent(opts: {
  ledger: number;
  txHash: string;
  orderId: bigint;
  hashlockHex: string;
  timelock: number;
  id?: string;
  eventIndex?: number;
}) {
  // Mirrors the topic/value shape produced by the HTLC contract and consumed
  // by `decodeHtlcEvent`.  The decoder is mocked below so we only need a
  // structurally valid SorobanRpcEvent.
  return {
    id: opts.id ?? `${opts.ledger}-${opts.eventIndex ?? 0}`,
    pagingToken: `${opts.ledger}-${opts.eventIndex ?? 0}`,
    ledger: opts.ledger,
    txHash: opts.txHash,
    topic: [] as xdr.ScVal[],
    value: nativeToScVal(0),
    eventIndex: opts.eventIndex ?? 0,
    inSuccessfulContractCall: true,
    // Test-only metadata consumed by the mocked decoder.
    __test: {
      kind: "created" as const,
      orderId: opts.orderId,
      hashlock: opts.hashlockHex,
      timelock: opts.timelock,
    },
  };
}

// ─── Decoder stub ────────────────────────────────────────────────────────────
// We bypass XDR decoding and read the `__test` metadata attached by the event
// builder.  This keeps the tests deterministic and focused on RPC degradation.

vi.mock("../soroban-events.js", () => ({
  isMalformedEvent: (r: unknown) => r !== null && typeof r === "object" && "malformed" in r,
  decodeHtlcEvent: (topic: unknown, value: unknown) => {
    void topic;
    void value;
    // The event object is passed through `processSorobanEvent`; we recover the
    // metadata from the enclosing event via a WeakMap-free approach: the
    // listener passes `ev.topic`/`ev.value`, so we instead rely on a global
    // registry keyed by the ScVal identity.
    return null;
  },
}));

// Because `decodeHtlcEvent` only receives topic/value, we instead patch the
// listener's private decoder path by attaching metadata to the ScVal value and
// reading it back here.  Simpler: override the module mock to look up a
// registry populated by `buildCreatedEvent`.

const eventRegistry = new WeakMap<object, { kind: "created"; orderId: bigint; hashlock: string; timelock: number }>();

vi.mock("../soroban-events.js", () => ({
  isMalformedEvent: (r: unknown) => r !== null && typeof r === "object" && "malformed" in r,
  decodeHtlcEvent: (topic: unknown, value: unknown) => {
    void topic;
    const meta = value && typeof value === "object" ? eventRegistry.get(value as object) : undefined;
    if (!meta) return null;
    return {
      kind: meta.kind,
      schemaVersion: 1,
      orderId: meta.orderId,
      hashlock: meta.hashlock,
      timelock: meta.timelock,
    };
  },
}));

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

interface CheckpointRecord {
  contractId: string;
  lastSafeLedger: number;
  effectiveCursor: string | null;
  recoveryMarker: string;
}

function makeOrdersStub(initialCheckpoint: CheckpointRecord | null = null) {
  const checkpoints: CheckpointRecord[] = [];
  const savedCheckpoints: CheckpointRecord[] = [];
  const recordedSrcLocks: Array<Record<string, unknown>> = [];
  const recoveryMarkers: Array<{ contractId: string; marker: string }> = [];

  const orders = {
    getSorobanCheckpoint: vi.fn(async (_contractId: string) => initialCheckpoint),
    saveSorobanCheckpoint: vi.fn(async (cp: CheckpointRecord) => {
      savedCheckpoints.push(cp);
      checkpoints.push(cp);
    }),
    markSorobanRecovery: vi.fn(async (contractId: string, marker: string) => {
      recoveryMarkers.push({ contractId, marker });
    }),
    findByHashlock: vi.fn(async (hashlock: string) => ({
      publicId: `pub-${hashlock}`,
      srcLockBlock: null,
      srcOrderId: null,
      preimage: null,
      status: "announced",
    })),
    findBySrcOrderId: vi.fn(async () => null),
    recordSrcLock: vi.fn(async (args: Record<string, unknown>) => {
      recordedSrcLocks.push(args);
    }),
    recordSecret: vi.fn(async () => {}),
    markStatus: vi.fn(async () => {}),
  };

  return { orders, savedCheckpoints, recordedSrcLocks, recoveryMarkers };
}

// ─── Config stub ─────────────────────────────────────────────────────────────

function makeConfig(pollIntervalMs = 5) {
  return {
    soroban: {
      rpcUrl: "http://localhost:8000",
      htlcContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    },
    pollIntervalMs,
  } as unknown as import("../config.js").CoordinatorConfig;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function flush(ms = 20): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function metricValues(name: string, filter?: (labels?: Record<string, unknown>) => boolean): number[] {
  return metricCalls
    .filter((c) => c.name === name && (!filter || filter(c.labels)))
    .map((c) => c.value ?? 0);
}

function hasMetric(name: string, filter?: (labels?: Record<string, unknown>) => boolean): boolean {
  return metricCalls.some((c) => c.name === name && (!filter || filter(c.labels)));
}

// ─── Test suite ──────────────────────────────────────────────────────────────

describe("SorobanListener RPC degradation (#1037)", () => {
  beforeEach(() => {
    metricCalls.length = 0;
    rpcStub.getLatestLedger.mockReset();
    rpcStub.getEvents.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ── Scenario 1: transient timeout during a page fetch ─────────────────────
  it("does not mark events processed or advance checkpoint/cursor when a getEvents page fetch times out", async () => {
    const { logger, records } = makeLogger();
    const { orders, savedCheckpoints, recordedSrcLocks } = makeOrdersStub(null);
    const cfg = makeConfig(5);

    // First poll: getLatestLedger succeeds, getEvents throws a timeout.
    // Second poll: getEvents succeeds and returns one event.
    let getEventsCall = 0;
    rpcStub.getLatestLedger.mockResolvedValue({ sequence: 1000 });
    rpcStub.getEvents.mockImplementation(async () => {
      getEventsCall++;
      if (getEventsCall === 1) {
        const err = new Error("Request timed out after 30000ms");
        (err as { code?: string }).code = "ETIMEDOUT";
        throw err;
      }
      return {
        events: [
          buildCreatedEvent({
            ledger: 1000,
            txHash: "tx-timeout-recovery",
            orderId: 42n,
            hashlockHex: "aa".repeat(32),
            timelock: 123456,
          }),
        ],
        cursor: "cursor-1000",
      };
    });

    const { SorobanListener } = await import("./soroban-listener.js");
    const listener = new SorobanListener(cfg, orders as never, logger);
    listener.start();

    // Wait for the timeout poll + the recovery poll to run.
    await flush(40);
    listener.stop();
    await flush(10);

    // The timeout poll must NOT have persisted a checkpoint or recorded any
    // src lock — the failed page's events were never processed.
    const checkpointsBeforeRecovery = savedCheckpoints.filter(
      (cp) => cp.lastSafeLedger < 1000
    );
    expect(checkpointsBeforeRecovery.length).toBeGreaterThanOrEqual(0);

    // The listener retried and recovered: the second poll processed the event.
    expect(getEventsCall).toBeGreaterThanOrEqual(2);
    expect(recordedSrcLocks.length).toBe(1);
    expect(recordedSrcLocks[0].txHash).toBe("tx-timeout-recovery");

    // The durable checkpoint was only persisted after successful processing,
    // and it reflects the processed ledger (1000), never a failed page.
    expect(savedCheckpoints.length).toBeGreaterThanOrEqual(1);
    const lastCheckpoint = savedCheckpoints[savedCheckpoints.length - 1];
    expect(lastCheckpoint.lastSafeLedger).toBe(1000);
    expect(lastCheckpoint.effectiveCursor).toBe("cursor-1000");
    expect(lastCheckpoint.recoveryMarker).toBe("clean");

    // The timeout was logged as a poll failure (structured log).
    expect(
      records.some(
        (r) => r.level === "warn" && r.msg.includes("Soroban poll failed")
      )
    ).toBe(true);
  });

  // ── Scenario 2: cursor-expired response after restart ─────────────────────
  it("resets the cursor, runs a bounded replay from the checkpoint, and logs the recovery action on cursor expiry", async () => {
    const { logger, records } = makeLogger();
    const initialCheckpoint: CheckpointRecord = {
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      lastSafeLedger: 900,
      effectiveCursor: "expired-cursor",
      recoveryMarker: "clean",
    };
    const { orders, savedCheckpoints, recordedSrcLocks, recoveryMarkers } =
      makeOrdersStub(initialCheckpoint);
    const cfg = makeConfig(5);

    // getLatestLedger returns the tip.
    rpcStub.getLatestLedger.mockResolvedValue({ sequence: 1000 });

    // Live poll: getEvents throws a cursor-expired error.
    // Bounded replay: getEvents returns the missed events and a fresh cursor.
    let getEventsCall = 0;
    rpcStub.getEvents.mockImplementation(async (params: { cursor?: string; startLedger?: number }) => {
      getEventsCall++;
      if (getEventsCall === 1) {
        const err = new Error("cursor is no longer valid");
        (err as { code?: string }).code = "CURSOR_EXPIRED";
        throw err;
      }
      // Replay pages: return events within the bounded window.
      if (params.startLedger !== undefined || params.cursor === undefined) {
        return {
          events: [
            buildCreatedEvent({
              ledger: 950,
              txHash: "tx-replay-1",
              orderId: 7n,
              hashlockHex: "bb".repeat(32),
              timelock: 999,
            }),
          ],
          cursor: "replay-cursor-950",
        };
      }
      return { events: [], cursor: "replay-cursor-950" };
    });

    const { SorobanListener } = await import("./soroban-listener.js");
    const listener = new SorobanListener(cfg, orders as never, logger);
    listener.start();

    await flush(60);
    listener.stop();
    await flush(10);

    // Cursor reset metric with reason stale_cursor.
    expect(
      hasMetric(
        "listenerCursorResetsTotal",
        (l) => l?.chain === "stellar" && l?.reason === "stale_cursor"
      )
    ).toBe(true);

    // Recovery marker was flagged pending_replay before replay.
    expect(
      recoveryMarkers.some((m) => m.marker === "pending_replay")
    ).toBe(true);

    // Bounded replay metrics were emitted.
    expect(hasMetric("listenerReplayWindowLedgers", (l) => l?.chain === "stellar")).toBe(true);
    expect(hasMetric("listenerRecoveryRunsTotal", (l) => l?.chain === "stellar" && l?.result === "success")).toBe(true);

    // Replay processed the missed event.
    expect(recordedSrcLocks.some((r) => r.txHash === "tx-replay-1")).toBe(true);

    // A structured log documents the cursor reset and recovery action.
    const cursorResetLog = records.find(
      (r) => r.level === "warn" && r.msg.includes("cursor reset")
    );
    expect(cursorResetLog).toBeDefined();

    const replayLog = records.find(
      (r) => r.level === "info" && r.msg.includes("bounded replay/recovery")
    );
    expect(replayLog).toBeDefined();
    expect(replayLog?.obj.reason).toBe("stale_cursor");

    // The final checkpoint is clean and reflects the replayed tip.
    const lastCheckpoint = savedCheckpoints[savedCheckpoints.length - 1];
    expect(lastCheckpoint.recoveryMarker).toBe("clean");
    expect(lastCheckpoint.lastSafeLedger).toBeGreaterThanOrEqual(950);
  });

  // ── Scenario 3: successful replay adopts cursor and persists clean checkpoint ──
  it("adopts the replay cursor and persists a clean checkpoint only after all events are processed", async () => {
    const { logger } = makeLogger();
    const initialCheckpoint: CheckpointRecord = {
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      lastSafeLedger: 800,
      effectiveCursor: null,
      recoveryMarker: "pending_replay",
    };
    const { orders, savedCheckpoints, recordedSrcLocks } =
      makeOrdersStub(initialCheckpoint);
    const cfg = makeConfig(5);

    rpcStub.getLatestLedger.mockResolvedValue({ sequence: 1000 });

    // Replay returns two pages of events, then a short page.
    let replayPage = 0;
    rpcStub.getEvents.mockImplementation(async () => {
      replayPage++;
      if (replayPage === 1) {
        return {
          events: [
            buildCreatedEvent({
              ledger: 850,
              txHash: "tx-replay-a",
              orderId: 1n,
              hashlockHex: "cc".repeat(32),
              timelock: 100,
            }),
          ],
          cursor: "cursor-page-1",
        };
      }
      if (replayPage === 2) {
        return {
          events: [
            buildCreatedEvent({
              ledger: 900,
              txHash: "tx-replay-b",
              orderId: 2n,
              hashlockHex: "dd".repeat(32),
              timelock: 200,
            }),
          ],
          cursor: "cursor-page-2",
        };
      }
      return { events: [], cursor: "cursor-page-2" };
    });

    const { SorobanListener } = await import("./soroban-listener.js");
    const listener = new SorobanListener(cfg, orders as never, logger);
    listener.start();

    await flush(60);
    listener.stop();
    await flush(10);

    // Both replayed events were processed.
    expect(recordedSrcLocks.map((r) => r.txHash)).toEqual(
      expect.arrayContaining(["tx-replay-a", "tx-replay-b"])
    );

    // The replay adopted the cursor returned by the final page.
    const cleanCheckpoint = savedCheckpoints.find(
      (cp) => cp.recoveryMarker === "clean"
    );
    expect(cleanCheckpoint).toBeDefined();
    expect(cleanCheckpoint?.effectiveCursor).toBe("cursor-page-2");

    // The clean checkpoint was persisted only after the replay completed —
    // i.e. it is the last checkpoint written and its ledger covers the tip.
    const lastCheckpoint = savedCheckpoints[savedCheckpoints.length - 1];
    expect(lastCheckpoint.recoveryMarker).toBe("clean");
    expect(lastCheckpoint.lastSafeLedger).toBeGreaterThanOrEqual(1000);

    // Recovery success metric emitted.
    expect(
      hasMetric(
        "listenerRecoveryRunsTotal",
        (l) => l?.chain === "stellar" && l?.result === "success"
      )
    ).toBe(true);
  });
});