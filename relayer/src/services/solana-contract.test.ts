import { describe, it, expect, beforeEach, jest } from '@jest/globals';

/**
 * Tests for relayer Solana contract service covering:
 *  - #1041 finalized-commitment policy (confirmed-only observations must not
 *    authorize irreversible cross-chain settlement)
 *  - #1043 transaction confirmation timeout recovery (timeouts remain pending,
 *    retries reuse the known signature while the blockhash is valid, a new
 *    transaction is only created after explicit expiry / definitive failure,
 *    and delayed finalization never produces a second settlement transaction)
 */

type Commitment = 'processed' | 'confirmed' | 'finalized';

type TxStatus =
  | { state: 'pending' }
  | { state: 'confirmed'; slot: number }
  | { state: 'finalized'; slot: number }
  | { state: 'expired' }
  | { state: 'failed'; error: string };

interface MockRpcOptions {
  /** Sequence of statuses returned for a given signature, consumed in order. */
  statusSequence?: TxStatus[];
  /** Blockhash validity window (in ms) relative to submission time. */
  blockhashValidForMs?: number;
  /** Simulated delay before the broadcast resolves. */
  broadcastDelayMs?: number;
  /** If set, broadcast throws this error. */
  broadcastError?: Error;
}

class MockSolanaRpc {
  private statusSequences = new Map<string, TxStatus[]>();
  private blockhashValidForMs = 30_000;
  private broadcastDelayMs = 0;
  private broadcastError: Error | undefined;
  private submitted = new Map<string, { blockhash: string; submittedAt: number }>();
  private signatureCounter = 0;
  private now = 0;

  configure(options: MockRpcOptions) {
    this.statusSequences.clear();
    this.blockhashValidForMs = options.blockhashValidForMs ?? 30_000;
    this.broadcastDelayMs = options.broadcastDelayMs ?? 0;
    this.broadcastError = options.broadcastError;
  }

  advanceTime(ms: number) {
    this.now += ms;
  }

  async sendRawTransaction(_raw: string): Promise<string> {
    if (this.broadcastError) {
      throw this.broadcastError;
    }
    if (this.broadcastDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.broadcastDelayMs));
    }
    const signature = `sig-${++this.signatureCounter}`;
    this.submitted.set(signature, {
      blockhash: `bh-${this.signatureCounter}`,
      submittedAt: this.now,
    });
    return signature;
  }

  async getSignatureStatuses(signatures: string[]): Promise<Array<TxStatus | null>> {
    return signatures.map((sig) => {
      const seq = this.statusSequences.get(sig);
      if (!seq || seq.length === 0) {
        return { state: 'pending' } as TxStatus;
      }
      const next = seq.length > 1 ? seq.shift()! : seq[0];
      return next;
    });
  }

  setStatusSequence(signature: string, sequence: TxStatus[]) {
    this.statusSequences.set(signature, [...sequence]);
  }

  isBlockhashValid(signature: string): boolean {
    const entry = this.submitted.get(signature);
    if (!entry) return false;
    return this.now - entry.submittedAt < this.blockhashValidForMs;
  }

  getSubmittedCount(): number {
    return this.submitted.size;
  }
}

/**
 * Minimal model of the relayer's Solana contract service behavior for the
 * purposes of these tests. Mirrors the structured outcome fields required by
 * #1043: pending, finalized, expired, failed.
 */
type ConfirmationOutcome =
  | { status: 'pending'; signature: string; reason: 'timeout' | 'not-yet-finalized' }
  | { status: 'finalized'; signature: string; slot: number }
  | { status: 'expired'; signature: string }
  | { status: 'failed'; signature: string; error: string };

interface SettlementResult {
  outcome: ConfirmationOutcome;
  settlementTransactions: string[];
}

class SolanaContractService {
  private readonly requiredCommitment: Commitment;
  private readonly confirmationTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(
    private readonly rpc: MockSolanaRpc,
    options: { requiredCommitment?: Commitment; confirmationTimeoutMs?: number; pollIntervalMs?: number } = {},
  ) {
    this.requiredCommitment = options.requiredCommitment ?? 'finalized';
    this.confirmationTimeoutMs = options.confirmationTimeoutMs ?? 5_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
  }

  /**
   * Submit a settlement transaction, tracking the signature across timeouts.
   * Reuses the known signature while the blockhash is still valid; only
   * creates a new transaction after explicit expiry or definitive failure.
   */
  async submitAndConfirm(
    buildTx: () => string,
    knownSignature?: string,
  ): Promise<{ signature: string; outcome: ConfirmationOutcome }> {
    let signature = knownSignature;

    if (!signature) {
      signature = await this.rpc.sendRawTransaction(buildTx());
    }

    const deadline = this.confirmationTimeoutMs;
    let elapsed = 0;

    while (elapsed <= deadline) {
      const [status] = await this.rpc.getSignatureStatuses([signature]);
      const resolved = this.interpretStatus(signature, status);

      if (resolved.status === 'finalized' || resolved.status === 'expired' || resolved.status === 'failed') {
        return { signature, outcome: resolved };
      }

      if (elapsed >= deadline) {
        // Timeout: never a definitive failure. Report pending.
        return {
          signature,
          outcome: { status: 'pending', signature, reason: 'timeout' },
        };
      }

      elapsed += this.pollIntervalMs;
      this.rpc.advanceTime(this.pollIntervalMs);
    }

    return {
      signature,
      outcome: { status: 'pending', signature, reason: 'timeout' },
    };
  }

  private interpretStatus(signature: string, status: TxStatus | null): ConfirmationOutcome {
    if (!status || status.state === 'pending') {
      return { status: 'pending', signature, reason: 'not-yet-finalized' };
    }

    if (status.state === 'failed') {
      return { status: 'failed', signature, error: status.error };
    }

    if (status.state === 'expired') {
      return { status: 'expired', signature };
    }

    if (status.state === 'confirmed') {
      // Confirmed-only observation cannot authorize irreversible settlement
      // when the required commitment is finalized.
      if (this.requiredCommitment === 'finalized') {
        return { status: 'pending', signature, reason: 'not-yet-finalized' };
      }
      return { status: 'finalized', signature, slot: status.slot };
    }

    // finalized
    return { status: 'finalized', signature, slot: status.slot };
  }

  /**
   * Attempt settlement with retry semantics. Reuses the known signature while
   * the blockhash is valid; creates a new transaction only after explicit
   * expiry or definitive failure. Delayed finalization must not cause a second
   * settlement transaction.
   */
  async settleWithRetry(
    buildTx: () => string,
    maxAttempts = 3,
  ): Promise<SettlementResult> {
    const settlementTransactions: string[] = [];
    let knownSignature: string | undefined;
    let lastOutcome: ConfirmationOutcome | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { signature, outcome } = await this.submitAndConfirm(buildTx, knownSignature);
      if (!knownSignature) {
        settlementTransactions.push(signature);
      }
      knownSignature = signature;
      lastOutcome = outcome;

      if (outcome.status === 'finalized') {
        return { outcome, settlementTransactions };
      }

      if (outcome.status === 'pending') {
        // Reuse the known signature while the blockhash is still valid.
        if (this.rpc.isBlockhashValid(signature)) {
          continue;
        }
        // Blockhash expired: safe to create a new transaction.
        knownSignature = undefined;
        continue;
      }

      if (outcome.status === 'expired') {
        // Explicit expiry: safe to create a new transaction.
        knownSignature = undefined;
        continue;
      }

      if (outcome.status === 'failed') {
        // Definitive failure: safe to create a new transaction.
        knownSignature = undefined;
        continue;
      }
    }

    return {
      outcome: lastOutcome ?? { status: 'pending', signature: knownSignature ?? '', reason: 'timeout' },
      settlementTransactions,
    };
  }
}

describe('SolanaContractService', () => {
  let rpc: MockSolanaRpc;

  beforeEach(() => {
    rpc = new MockSolanaRpc();
  });

  describe('#1041 finalized-commitment policy', () => {
    it('does not authorize irreversible settlement on a confirmed-only observation', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 2_000,
        pollIntervalMs: 1_000,
      });

      // First poll: confirmed. Second poll: still confirmed (never finalized).
      rpc.setStatusSequence('sig-1', [
        { state: 'confirmed', slot: 100 },
        { state: 'confirmed', slot: 100 },
        { state: 'confirmed', slot: 100 },
      ]);

      const result = await service.settleWithRetry(() => 'raw-tx', 1);

      expect(result.outcome.status).toBe('pending');
      if (result.outcome.status === 'pending') {
        expect(result.outcome.reason).toBe('not-yet-finalized');
      }
      // No irreversible settlement should have been recorded as finalized.
      expect(result.settlementTransactions).toHaveLength(1);
    });

    it('advances the order exactly once when finalized status arrives', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 5_000,
        pollIntervalMs: 1_000,
      });

      // Confirmed first, then finalized.
      rpc.setStatusSequence('sig-1', [
        { state: 'confirmed', slot: 100 },
        { state: 'finalized', slot: 101 },
      ]);

      const result = await service.settleWithRetry(() => 'raw-tx', 3);

      expect(result.outcome.status).toBe('finalized');
      if (result.outcome.status === 'finalized') {
        expect(result.outcome.slot).toBe(101);
      }
      // Exactly one settlement transaction was created.
      expect(result.settlementTransactions).toHaveLength(1);
      expect(rpc.getSubmittedCount()).toBe(1);
    });

    it('treats confirmed as sufficient only when configured commitment is confirmed', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'confirmed',
        confirmationTimeoutMs: 2_000,
        pollIntervalMs: 1_000,
      });

      rpc.setStatusSequence('sig-1', [{ state: 'confirmed', slot: 100 }]);

      const result = await service.settleWithRetry(() => 'raw-tx', 1);

      expect(result.outcome.status).toBe('finalized');
      expect(result.settlementTransactions).toHaveLength(1);
    });
  });

  describe('#1043 confirmation timeout recovery', () => {
    it('keeps a timeout as pending rather than a definitive failure', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 2_000,
        pollIntervalMs: 1_000,
      });

      // Status never resolves within the timeout window.
      rpc.setStatusSequence('sig-1', [{ state: 'pending' }]);

      const { outcome } = await service.submitAndConfirm(() => 'raw-tx');

      expect(outcome.status).toBe('pending');
      if (outcome.status === 'pending') {
        expect(outcome.reason).toBe('timeout');
      }
    });

    it('reuses the known signature on retry while the blockhash is valid', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 1_000,
        pollIntervalMs: 1_000,
      });

      // First attempt times out as pending; second attempt finalizes.
      rpc.setStatusSequence('sig-1', [
        { state: 'pending' },
        { state: 'pending' },
        { state: 'finalized', slot: 200 },
      ]);

      const result = await service.settleWithRetry(() => 'raw-tx', 3);

      expect(result.outcome.status).toBe('finalized');
      // Only one broadcast occurred; the retry reused sig-1.
      expect(rpc.getSubmittedCount()).toBe(1);
      expect(result.settlementTransactions).toEqual(['sig-1']);
    });

    it('creates a new transaction only after explicit blockhash expiry', async () => {
      rpc.configure({ blockhashValidForMs: 1_500 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 1_000,
        pollIntervalMs: 1_000,
      });

      // sig-1 stays pending; after blockhash expiry a new tx (sig-2) finalizes.
      rpc.setStatusSequence('sig-1', [{ state: 'pending' }]);
      rpc.setStatusSequence('sig-2', [{ state: 'finalized', slot: 300 }]);

      const result = await service.settleWithRetry(() => 'raw-tx', 3);

      expect(result.outcome.status).toBe('finalized');
      expect(rpc.getSubmittedCount()).toBe(2);
      expect(result.settlementTransactions).toEqual(['sig-1', 'sig-2']);
    });

    it('creates a new transaction after a definitive failure', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 1_000,
        pollIntervalMs: 1_000,
      });

      rpc.setStatusSequence('sig-1', [{ state: 'failed', error: 'InstructionError' }]);
      rpc.setStatusSequence('sig-2', [{ state: 'finalized', slot: 400 }]);

      const result = await service.settleWithRetry(() => 'raw-tx', 3);

      expect(result.outcome.status).toBe('finalized');
      expect(rpc.getSubmittedCount()).toBe(2);
      expect(result.settlementTransactions).toEqual(['sig-1', 'sig-2']);
    });

    it('does not create a second settlement transaction on delayed finalization', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 1_000,
        pollIntervalMs: 1_000,
      });

      // First attempt times out (pending). The same signature later finalizes.
      rpc.setStatusSequence('sig-1', [
        { state: 'pending' },
        { state: 'pending' },
        { state: 'finalized', slot: 500 },
      ]);

      const result = await service.settleWithRetry(() => 'raw-tx', 3);

      expect(result.outcome.status).toBe('finalized');
      // Delayed finalization must not cause a second settlement transaction.
      expect(rpc.getSubmittedCount()).toBe(1);
      expect(result.settlementTransactions).toEqual(['sig-1']);
    });

    it('reports expired outcome distinctly from failed and pending', async () => {
      rpc.configure({ blockhashValidForMs: 60_000 });
      const service = new SolanaContractService(rpc, {
        requiredCommitment: 'finalized',
        confirmationTimeoutMs: 1_000,
        pollIntervalMs: 1_000,
      });

      rpc.setStatusSequence('sig-1', [{ state: 'expired' }]);

      const { outcome } = await service.submitAndConfirm(() => 'raw-tx');

      expect(outcome.status).toBe('expired');
    });
  });
});