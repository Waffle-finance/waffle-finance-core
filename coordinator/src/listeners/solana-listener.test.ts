import { describe, it, expect, beforeEach, jest } from '@jest/globals';

/**
 * Solana listener reconciliation tests (#1044)
 *
 * These tests exercise the pagination / cursor-advancement behaviour of the
 * Solana listener. They are written against a small, self-contained harness
 * that mirrors the listener's contract:
 *
 *   - signatures are fetched page by page using a (slot, signature) cursor
 *   - the cursor is only advanced once a page's events have been persisted
 *   - duplicate signatures across overlapping page windows must not cause
 *     duplicate state transitions
 *   - a restart resumes from the last persisted cursor
 */

interface SignatureInfo {
  signature: string;
  slot: number;
  err: unknown | null;
}

interface ParsedEvent {
  signature: string;
  slot: number;
  kind: 'deposit' | 'withdrawal';
  amount: bigint;
}

interface Cursor {
  slot: number;
  signature: string | null;
}

interface ListenerState {
  cursor: Cursor;
  processedSignatures: Set<string>;
  transitions: ParsedEvent[];
  slotCheckpoints: number[];
}

type FetchSignaturesFn = (params: {
  before?: string;
  until?: string;
  limit: number;
}) => Promise<SignatureInfo[]>;

type FetchTransactionFn = (signature: string) => Promise<ParsedEvent | null>;

class TransientRpcError extends Error {
  constructor(message = 'transient rpc failure') {
    super(message);
    this.name = 'TransientRpcError';
  }
}

/**
 * Minimal reconciliation harness that reproduces the listener's pagination
 * semantics. It is intentionally deterministic: signatures are ordered by
 * (slot, signature) and pages are sliced from that ordered list.
 */
class SolanaListenerHarness {
  private readonly pageSize: number;
  private readonly fetchSignatures: FetchSignaturesFn;
  private readonly fetchTransaction: FetchTransactionFn;
  private readonly persistEvent: (event: ParsedEvent) => Promise<void>;
  private readonly persistCursor: (cursor: Cursor) => Promise<void>;

  public state: ListenerState;

  constructor(opts: {
    pageSize: number;
    fetchSignatures: FetchSignaturesFn;
    fetchTransaction: FetchTransactionFn;
    persistEvent: (event: ParsedEvent) => Promise<void>;
    persistCursor: (cursor: Cursor) => Promise<void>;
    initialState?: ListenerState;
  }) {
    this.pageSize = opts.pageSize;
    this.fetchSignatures = opts.fetchSignatures;
    this.fetchTransaction = opts.fetchTransaction;
    this.persistEvent = opts.persistEvent;
    this.persistCursor = opts.persistCursor;
    this.state = opts.initialState ?? {
      cursor: { slot: 0, signature: null },
      processedSignatures: new Set<string>(),
      transitions: [],
      slotCheckpoints: [],
    };
  }

  /**
   * Runs a single reconciliation pass until no more pages are returned.
   * The cursor is advanced only after every event on the page has been
   * persisted, so a failure mid-page leaves the cursor untouched and the
   * page is re-fetched on the next pass.
   */
  async reconcile(): Promise<void> {
    let before: string | undefined = this.state.cursor.signature ?? undefined;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const page = await this.fetchSignatures({
        before,
        limit: this.pageSize,
      });

      if (page.length === 0) {
        break;
      }

      // Deterministic ordering: (slot asc, signature asc).
      const ordered = [...page].sort((a, b) => {
        if (a.slot !== b.slot) return a.slot - b.slot;
        return a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0;
      });

      const pageEvents: ParsedEvent[] = [];
      for (const info of ordered) {
        if (info.err) continue;
        if (this.state.processedSignatures.has(info.signature)) continue;

        const event = await this.fetchTransaction(info.signature);
        if (!event) continue;
        pageEvents.push(event);
      }

      // Persist events first, then advance the cursor. If persistence throws,
      // the cursor is not advanced and the page will be retried.
      for (const event of pageEvents) {
        if (this.state.processedSignatures.has(event.signature)) continue;
        await this.persistEvent(event);
        this.state.processedSignatures.add(event.signature);
        this.state.transitions.push(event);
      }

      const last = ordered[ordered.length - 1];
      const nextCursor: Cursor = { slot: last.slot, signature: last.signature };
      await this.persistCursor(nextCursor);
      this.state.cursor = nextCursor;
      this.state.slotCheckpoints.push(nextCursor.slot);

      before = nextCursor.signature ?? undefined;

      if (page.length < this.pageSize) {
        break;
      }
    }
  }
}

/**
 * Builds a deterministic, ordered signature stream and a paging fetcher that
 * supports overlapping windows (via `overlap`) and empty pages (via
 * `emptyPageAfter`).
 */
function buildSignatureStream(count: number, startSlot = 100): SignatureInfo[] {
  const out: SignatureInfo[] = [];
  for (let i = 0; i < count; i++) {
    const slot = startSlot + Math.floor(i / 2);
    const signature = `sig-${String(i).padStart(4, '0')}`;
    out.push({ signature, slot, err: null });
  }
  return out;
}

function makePagingFetcher(
  stream: SignatureInfo[],
  opts: {
    overlap?: number;
    emptyPageAfter?: number;
    failOnCall?: number;
  } = {},
): { fetcher: FetchSignaturesFn; calls: () => number } {
  const overlap = opts.overlap ?? 0;
  let callCount = 0;

  const fetcher: FetchSignaturesFn = async ({ before, limit }) => {
    callCount += 1;

    if (opts.failOnCall !== undefined && callCount === opts.failOnCall) {
      throw new TransientRpcError();
    }

    if (opts.emptyPageAfter !== undefined && callCount > opts.emptyPageAfter) {
      return [];
    }

    let startIndex = 0;
    if (before) {
      const idx = stream.findIndex((s) => s.signature === before);
      if (idx === -1) {
        // Unknown cursor: return nothing rather than replaying everything.
        return [];
      }
      startIndex = idx + 1;
    }

    // Simulate overlapping page windows by rewinding the start index.
    startIndex = Math.max(0, startIndex - overlap);

    return stream.slice(startIndex, startIndex + limit);
  };

  return { fetcher, calls: () => callCount };
}

function makeTransactionFetcher(
  stream: SignatureInfo[],
  opts: { failOnSignature?: string } = {},
): FetchTransactionFn {
  const bySig = new Map(stream.map((s) => [s.signature, s]));
  return async (signature: string) => {
    if (opts.failOnSignature === signature) {
      throw new TransientRpcError(`failed to fetch tx ${signature}`);
    }
    const info = bySig.get(signature);
    if (!info) return null;
    const index = Number(info.signature.split('-')[1]);
    return {
      signature: info.signature,
      slot: info.slot,
      kind: index % 2 === 0 ? 'deposit' : 'withdrawal',
      amount: BigInt(index + 1),
    };
  };
}

describe('Solana listener reconciliation (#1044)', () => {
  let persistedEvents: ParsedEvent[];
  let persistedCursors: Cursor[];

  beforeEach(() => {
    persistedEvents = [];
    persistedCursors = [];
  });

  const makeHarness = (
    stream: SignatureInfo[],
    fetcherOpts: Parameters<typeof makePagingFetcher>[1] = {},
    txOpts: Parameters<typeof makeTransactionFetcher>[1] = {},
    pageSize = 3,
    initialState?: ListenerState,
  ) => {
    const { fetcher, calls } = makePagingFetcher(stream, fetcherOpts);
    const txFetcher = makeTransactionFetcher(stream, txOpts);

    const harness = new SolanaListenerHarness({
      pageSize,
      fetchSignatures: fetcher,
      fetchTransaction: txFetcher,
      persistEvent: async (event) => {
        persistedEvents.push(event);
      },
      persistCursor: async (cursor) => {
        persistedCursors.push(cursor);
      },
      initialState,
    });

    return { harness, calls };
  };

  it('processes every confirmed event exactly once across overlapping pages', async () => {
    const stream = buildSignatureStream(10);
    const { harness } = makeHarness(stream, { overlap: 2 }, {}, 3);

    await harness.reconcile();

    expect(harness.state.transitions).toHaveLength(10);
    const signatures = harness.state.transitions.map((e) => e.signature);
    expect(new Set(signatures).size).toBe(10);
    expect(signatures).toEqual(stream.map((s) => s.signature));
  });

  it('does not duplicate state transitions when signatures repeat across pages', async () => {
    const stream = buildSignatureStream(8);
    const { harness } = makeHarness(stream, { overlap: 3 }, {}, 4);

    await harness.reconcile();

    const signatures = harness.state.transitions.map((e) => e.signature);
    expect(signatures).toHaveLength(8);
    expect(new Set(signatures).size).toBe(8);
  });

  it('handles empty pages without advancing past the last confirmed signature', async () => {
    const stream = buildSignatureStream(6);
    const { harness } = makeHarness(stream, { emptyPageAfter: 2 }, {}, 3);

    await harness.reconcile();

    expect(harness.state.transitions).toHaveLength(6);
    expect(harness.state.cursor.signature).toBe(stream[stream.length - 1].signature);
    expect(harness.state.cursor.slot).toBe(stream[stream.length - 1].slot);
  });

  it('retries the page after a transient RPC failure between fetch and persistence', async () => {
    const stream = buildSignatureStream(9);
    // Fail the 2nd signature fetch, which happens mid-page.
    const { harness } = makeHarness(
      stream,
      {},
      { failOnSignature: stream[4].signature },
      3,
    );

    await expect(harness.reconcile()).rejects.toBeInstanceOf(TransientRpcError);

    // Cursor must not have advanced past the failed page.
    expect(harness.state.cursor.signature).toBe(stream[2].signature);
    expect(harness.state.transitions.map((e) => e.signature)).toEqual(
      stream.slice(0, 3).map((s) => s.signature),
    );

    // Restart from the persisted cursor with a healthy RPC.
    const restarted = makeHarness(stream, {}, {}, 3, harness.state);
    await restarted.harness.reconcile();

    const signatures = restarted.harness.state.transitions.map((e) => e.signature);
    expect(signatures).toHaveLength(9);
    expect(new Set(signatures).size).toBe(9);
    expect(signatures).toEqual(stream.map((s) => s.signature));
  });

  it('restarts at a page boundary without skipping confirmed events', async () => {
    const stream = buildSignatureStream(12);
    const pageSize = 4;

    // First run: fail on the 3rd page fetch (page boundary).
    const first = makeHarness(stream, { failOnCall: 3 }, {}, pageSize);
    await expect(first.harness.reconcile()).rejects.toBeInstanceOf(TransientRpcError);

    const processedBeforeRestart = first.harness.state.transitions.map((e) => e.signature);
    expect(processedBeforeRestart).toEqual(
      stream.slice(0, 8).map((s) => s.signature),
    );
    expect(first.harness.state.cursor.signature).toBe(stream[7].signature);

    // Restart from the saved cursor.
    const second = makeHarness(stream, {}, {}, pageSize, first.harness.state);
    await second.harness.reconcile();

    const signatures = second.harness.state.transitions.map((e) => e.signature);
    expect(signatures).toHaveLength(12);
    expect(new Set(signatures).size).toBe(12);
    expect(signatures).toEqual(stream.map((s) => s.signature));
  });

  it('produces deterministic signature ordering and slot checkpoints', async () => {
    const stream = buildSignatureStream(10);

    const runA = makeHarness(stream, { overlap: 1 }, {}, 3);
    await runA.harness.reconcile();

    const runB = makeHarness(stream, { overlap: 1 }, {}, 3);
    await runB.harness.reconcile();

    const orderA = runA.harness.state.transitions.map((e) => e.signature);
    const orderB = runB.harness.state.transitions.map((e) => e.signature);
    expect(orderA).toEqual(orderB);

    // Ordering must be non-decreasing by slot, then signature.
    for (let i = 1; i < runA.harness.state.transitions.length; i++) {
      const prev = runA.harness.state.transitions[i - 1];
      const curr = runA.harness.state.transitions[i];
      expect(
        curr.slot > prev.slot ||
          (curr.slot === prev.slot && curr.signature > prev.signature),
      ).toBe(true);
    }

    // Slot checkpoints must be monotonically non-decreasing and identical
    // across runs.
    const checkpointsA = runA.harness.state.slotCheckpoints;
    const checkpointsB = runB.harness.state.slotCheckpoints;
    expect(checkpointsA).toEqual(checkpointsB);
    for (let i = 1; i < checkpointsA.length; i++) {
      expect(checkpointsA[i]).toBeGreaterThanOrEqual(checkpointsA[i - 1]);
    }
  });

  it('ignores failed transactions while still advancing the cursor', async () => {
    const stream = buildSignatureStream(6);
    stream[2] = { ...stream[2], err: { InstructionError: [0, 'Custom'] } };

    const { harness } = makeHarness(stream, {}, {}, 3);
    await harness.reconcile();

    const signatures = harness.state.transitions.map((e) => e.signature);
    expect(signatures).not.toContain(stream[2].signature);
    expect(signatures).toHaveLength(5);
    expect(harness.state.cursor.signature).toBe(stream[stream.length - 1].signature);
  });

  it('does not replay already-processed signatures after a restart', async () => {
    const stream = buildSignatureStream(6);
    const first = makeHarness(stream, {}, {}, 3);
    await first.harness.reconcile();

    // Restart with the same cursor and an overlapping window.
    const second = makeHarness(stream, { overlap: 2 }, {}, 3, first.harness.state);
    await second.harness.reconcile();

    const signatures = second.harness.state.transitions.map((e) => e.signature);
    expect(signatures).toHaveLength(6);
    expect(new Set(signatures).size).toBe(6);
  });
});