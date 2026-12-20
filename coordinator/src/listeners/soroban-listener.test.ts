import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SorobanListener } from './soroban-listener';
import { createLogger } from '../utils/logger';
import { MetricsRegistry } from '../metrics/registry';

// ---------------------------------------------------------------------------
// #1037 — Soroban RPC degradation tests (timeout + cursor expiry)
//
// Expected alert:
//   - `soroban_listener_rpc_errors_total` / `listenerCursorResetsTotal{reason="stale_cursor"}`
//     firing indicates the Soroban RPC endpoint is timing out or the stored
//     ledger cursor has expired on the RPC node.
//
// Operator recovery action:
//   1. Confirm RPC health (`getHealth`) and fail over to a healthy RPC endpoint
//      if the timeout persists beyond the configured retry budget.
//   2. On `stale_cursor`, the listener performs a bounded replay from the last
//      known checkpoint (`listenerReplayWindowLedgers`). Verify the replay
//      window covers the outage; if not, widen `replayWindowLedgers` or
//      re-bootstrap from a snapshot checkpoint.
//   3. Confirm `listenerRecoveryRunsTotal` increments and the checkpoint is
//      persisted as clean only after the replay completes.
// ---------------------------------------------------------------------------

type RpcError = Error & { code?: string | number; status?: number };

function makeTimeoutError(): RpcError {
  const err = new Error('request timed out') as RpcError;
  err.code = 'ETIMEDOUT';
  return err;
}

function makeCursorExpiredError(): RpcError {
  const err = new Error('cursor expired') as RpcError;
  err.code = 'CURSOR_EXPIRED';
  return err;
}

interface CheckpointStore {
  get(): Promise<{ ledger: number; cursor: string | null; clean: boolean } | null>;
  set(cp: { ledger: number; cursor: string | null; clean: boolean }): Promise<void>;
}

function makeCheckpointStore(initial: { ledger: number; cursor: string | null; clean: boolean } | null = null) {
  let current = initial;
  const writes: Array<{ ledger: number; cursor: string | null; clean: boolean }> = [];
  const store: CheckpointStore = {
    async get() {
      return current;
    },
    async set(cp) {
      current = cp;
      writes.push(cp);
    },
  };
  return { store, writes, peek: () => current };
}

function makeEvent(ledger: number, id: string) {
  return {
    ledger,
    ledgerClosedAt: new Date(1700000000 + ledger).toISOString(),
    contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
    id,
    topic: ['transfer'],
    value: { amount: '1' },
  };
}

describe('SorobanListener RPC degradation (#1037)', () => {
  let logger: ReturnType<typeof createLogger>;
  let metrics: MetricsRegistry;
  let logEntries: Array<{ level: string; msg: string; fields?: Record<string, unknown> }>;

  beforeEach(() => {
    logEntries = [];
    logger = createLogger({
      level: 'debug',
      sink: (entry) => logEntries.push(entry as any),
    });
    metrics = new MetricsRegistry();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not advance checkpoint/cursor or mark events processed when a page fetch times out', async () => {
    const { store, writes, peek } = makeCheckpointStore({
      ledger: 100,
      cursor: 'cursor-100',
      clean: true,
    });

    const processed: string[] = [];
    const rpc = {
      getEvents: vi.fn().mockRejectedValue(makeTimeoutError()),
    };

    const listener = new SorobanListener({
      rpc: rpc as any,
      checkpointStore: store,
      logger,
      metrics,
      onEvent: async (ev: any) => {
        processed.push(ev.id);
      },
      startLedger: 100,
      pageSize: 10,
      maxRetries: 0,
    });

    await expect(listener.pollOnce()).rejects.toThrow(/timed out/i);

    // No events were processed.
    expect(processed).toEqual([]);

    // No checkpoint writes occurred.
    expect(writes).toEqual([]);
    expect(peek()).toEqual({ ledger: 100, cursor: 'cursor-100', clean: true });

    // Cursor was not advanced in-memory either.
    expect(listener.getCursor()).toBe('cursor-100');
    expect(listener.getLastProcessedLedger()).toBe(100);

    // Observability: structured log + metric for the RPC failure.
    expect(
      logEntries.some(
        (e) =>
          e.level === 'error' &&
          /getEvents/i.test(e.msg) &&
          (e.fields?.code === 'ETIMEDOUT' || /timed out/i.test(String(e.fields?.error ?? ''))),
      ),
    ).toBe(true);

    const rpcErrors = metrics.getCounter('listenerRpcErrorsTotal', { op: 'getEvents' });
    expect(rpcErrors).toBeGreaterThanOrEqual(1);
  });

  it('reports cursor expiry after restart and performs a bounded replay from the known checkpoint', async () => {
    const { store, writes, peek } = makeCheckpointStore({
      ledger: 200,
      cursor: 'cursor-200',
      clean: true,
    });

    const processed: string[] = [];
    const replayWindow = 50;

    // First call after restart: RPC rejects with cursor-expired.
    // Subsequent calls: replay from checkpoint ledger (200) up to current head (230).
    const headLedger = 230;
    const rpc = {
      getEvents: vi
        .fn()
        .mockRejectedValueOnce(makeCursorExpiredError())
        .mockImplementation(async (req: { startLedger?: number; cursor?: string }) => {
          // Replay must start from the known checkpoint ledger, not from a cursor.
          expect(req.cursor).toBeUndefined();
          expect(req.startLedger).toBe(200);
          const events = [];
          for (let l = req.startLedger!; l <= headLedger; l++) {
            events.push(makeEvent(l, `ev-${l}`));
          }
          return { events, latestLedger: headLedger, cursor: `cursor-${headLedger}` };
        }),
    };

    const listener = new SorobanListener({
      rpc: rpc as any,
      checkpointStore: store,
      logger,
      metrics,
      onEvent: async (ev: any) => {
        processed.push(ev.id);
      },
      startLedger: 200,
      pageSize: 100,
      maxRetries: 0,
      replayWindowLedgers: replayWindow,
    });

    // Restart: listener loads checkpoint (200, cursor-200) and polls.
    await listener.start();
    await listener.pollOnce();

    // Bounded replay: events from 200..230 processed exactly once.
    expect(processed.length).toBe(headLedger - 200 + 1);
    expect(processed[0]).toBe('ev-200');
    expect(processed[processed.length - 1]).toBe(`ev-${headLedger}`);

    // Replay window metric recorded and bounded by configured window.
    const replayWindowMetric = metrics.getGauge('listenerReplayWindowLedgers');
    expect(replayWindowMetric).toBeLessThanOrEqual(replayWindow);
    expect(replayWindowMetric).toBeGreaterThan(0);

    // Cursor reset metric with reason=stale_cursor.
    const resets = metrics.getCounter('listenerCursorResetsTotal', { reason: 'stale_cursor' });
    expect(resets).toBe(1);

    // Recovery run metric incremented.
    const recoveries = metrics.getCounter('listenerRecoveryRunsTotal');
    expect(recoveries).toBe(1);

    // Structured log entry describing the cursor expiry and recovery.
    expect(
      logEntries.some(
        (e) =>
          e.level === 'warn' &&
          /cursor expired/i.test(e.msg) &&
          e.fields?.reason === 'stale_cursor',
      ),
    ).toBe(true);

    // Checkpoint persisted as clean only after successful processing.
    expect(writes.length).toBeGreaterThanOrEqual(1);
    const last = writes[writes.length - 1];
    expect(last.ledger).toBe(headLedger);
    expect(last.cursor).toBe(`cursor-${headLedger}`);
    expect(last.clean).toBe(true);
    expect(peek()).toEqual(last);

    await listener.stop();
  });

  it('adopts the cursor and persists a clean checkpoint only after a successful replay', async () => {
    const { store, writes } = makeCheckpointStore({
      ledger: 300,
      cursor: 'cursor-300',
      clean: true,
    });

    const processed: string[] = [];
    const headLedger = 310;

    const rpc = {
      getEvents: vi
        .fn()
        // First attempt: cursor expired.
        .mockRejectedValueOnce(makeCursorExpiredError())
        // Replay attempt: succeeds and returns events + new cursor.
        .mockResolvedValueOnce({
          events: [
            makeEvent(301, 'ev-301'),
            makeEvent(302, 'ev-302'),
            makeEvent(303, 'ev-303'),
          ],
          latestLedger: headLedger,
          cursor: 'cursor-303',
        }),
    };

    const listener = new SorobanListener({
      rpc: rpc as any,
      checkpointStore: store,
      logger,
      metrics,
      onEvent: async (ev: any) => {
        processed.push(ev.id);
      },
      startLedger: 300,
      pageSize: 10,
      maxRetries: 0,
      replayWindowLedgers: 50,
    });

    await listener.start();
    await listener.pollOnce();

    // Events processed in order.
    expect(processed).toEqual(['ev-301', 'ev-302', 'ev-303']);

    // Cursor adopted from the successful replay response.
    expect(listener.getCursor()).toBe('cursor-303');
    expect(listener.getLastProcessedLedger()).toBe(303);

    // Checkpoint persisted as clean only after processing completed.
    expect(writes.length).toBeGreaterThanOrEqual(1);
    const last = writes[writes.length - 1];
    expect(last).toEqual({ ledger: 303, cursor: 'cursor-303', clean: true });

    // Observability: recovery run recorded and cursor reset counted.
    expect(metrics.getCounter('listenerRecoveryRunsTotal')).toBe(1);
    expect(metrics.getCounter('listenerCursorResetsTotal', { reason: 'stale_cursor' })).toBe(1);

    // Structured log for successful recovery.
    expect(
      logEntries.some(
        (e) =>
          e.level === 'info' &&
          /recovery/i.test(e.msg) &&
          e.fields?.cursor === 'cursor-303',
      ),
    ).toBe(true);

    await listener.stop();
  });
});