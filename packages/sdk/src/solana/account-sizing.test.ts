import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ACCOUNT_LAYOUTS,
  calculateRentExemptMinimum,
  estimateAccountRent,
  checkAccountInitialization,
  runAccountInitPreflight,
  type RentEstimate,
  type PreflightDiagnostics,
} from './account-sizing';

/**
 * Mocked Solana RPC surface used by the account-sizing helpers.
 * Only the methods exercised by preflight are stubbed.
 */
const mockRpc = {
  getMinimumBalanceForRentExemption: vi.fn(),
  getAccountInfo: vi.fn(),
  getBalance: vi.fn(),
};

vi.mock('./rpc', () => ({
  getSolanaRpc: () => mockRpc,
}));

describe('Solana account sizing and rent estimation (#1042)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: 1 SOL = 1_000_000_000 lamports, rent rate 3480 lamports/byte-year * 2 years
    mockRpc.getMinimumBalanceForRentExemption.mockImplementation(
      async (size: number) => BigInt(size) * 6960n + 890880n,
    );
    mockRpc.getAccountInfo.mockResolvedValue(null);
    mockRpc.getBalance.mockResolvedValue({ value: 10_000_000_000n });
  });

  describe('account layouts', () => {
    it('documents the byte size of every account layout', () => {
      // Layout sizes are derived from the on-chain program layout, not magic constants.
      expect(ACCOUNT_LAYOUTS.orderAccount.size).toBeGreaterThan(0);
      expect(ACCOUNT_LAYOUTS.tokenAccount.size).toBe(165);
      expect(ACCOUNT_LAYOUTS.orderAccount.size).toBe(ACCOUNT_LAYOUTS.orderAccount.fields.reduce(
        (total, field) => total + field.size,
        0,
      ));
    });

    it('derives rent from the actual layout size rather than a constant', async () => {
      const orderRent = await estimateAccountRent('orderAccount');
      const tokenRent = await estimateAccountRent('tokenAccount');

      expect(mockRpc.getMinimumBalanceForRentExemption).toHaveBeenCalledWith(
        ACCOUNT_LAYOUTS.orderAccount.size,
      );
      expect(mockRpc.getMinimumBalanceForRentExemption).toHaveBeenCalledWith(
        ACCOUNT_LAYOUTS.tokenAccount.size,
      );
      expect(orderRent.accountSize).toBe(ACCOUNT_LAYOUTS.orderAccount.size);
      expect(tokenRent.accountSize).toBe(ACCOUNT_LAYOUTS.tokenAccount.size);
      expect(orderRent.rentLamports).toBe(
        calculateRentExemptMinimum(ACCOUNT_LAYOUTS.orderAccount.size),
      );
      expect(tokenRent.rentLamports).toBe(
        calculateRentExemptMinimum(ACCOUNT_LAYOUTS.tokenAccount.size),
      );
    });
  });

  describe('rent changes', () => {
    it('reflects an increased rent rate returned by the cluster', async () => {
      const baseline = await estimateAccountRent('orderAccount');

      // Simulate a rent increase (e.g. cluster parameter change).
      mockRpc.getMinimumBalanceForRentExemption.mockImplementation(
        async (size: number) => BigInt(size) * 10_000n + 890880n,
      );

      const increased = await estimateAccountRent('orderAccount');

      expect(increased.rentLamports).toBeGreaterThan(baseline.rentLamports);
      expect(increased.accountSize).toBe(baseline.accountSize);
    });

    it('rejects preflight when the payer balance no longer covers the updated rent', async () => {
      const baseline = await estimateAccountRent('orderAccount');

      // Rent rises above the payer's balance.
      mockRpc.getMinimumBalanceForRentExemption.mockResolvedValue(
        baseline.rentLamports + 1_000_000n,
      );
      mockRpc.getBalance.mockResolvedValue({ value: baseline.rentLamports });

      const diagnostics = await runAccountInitPreflight({
        payer: 'Payer1111111111111111111111111111111111111111',
        accounts: ['orderAccount'],
      });

      expect(diagnostics.ok).toBe(false);
      expect(diagnostics.failure?.code).toBe('INSUFFICIENT_RENT');
      expect(diagnostics.failure?.message).toMatch(/rent/i);
    });
  });

  describe('insufficient payer balance', () => {
    it('rejects preflight before broadcasting when the payer cannot fund rent', async () => {
      const rent = await estimateAccountRent('orderAccount');
      mockRpc.getBalance.mockResolvedValue({ value: rent.rentLamports - 1n });

      const diagnostics = await runAccountInitPreflight({
        payer: 'Payer1111111111111111111111111111111111111111',
        accounts: ['orderAccount'],
      });

      expect(diagnostics.ok).toBe(false);
      expect(diagnostics.failure?.code).toBe('INSUFFICIENT_RENT');
      expect(diagnostics.estimatedRentLamports).toBeGreaterThanOrEqual(rent.rentLamports);
      expect(diagnostics.payer).toBe('Payer1111111111111111111111111111111111111111');
    });

    it('does not attempt to broadcast when preflight fails', async () => {
      const broadcast = vi.fn();
      mockRpc.getBalance.mockResolvedValue({ value: 0n });

      const diagnostics = await runAccountInitPreflight({
        payer: 'Payer1111111111111111111111111111111111111111',
        accounts: ['orderAccount'],
        broadcast,
      });

      expect(diagnostics.ok).toBe(false);
      expect(broadcast).not.toHaveBeenCalled();
    });
  });

  describe('already-initialized accounts', () => {
    it('skips rent funding for accounts that already exist on-chain', async () => {
      mockRpc.getAccountInfo.mockResolvedValue({
        data: Buffer.alloc(ACCOUNT_LAYOUTS.orderAccount.size),
        owner: 'Program111111111111111111111111111111111111111',
        lamports: 2_000_000n,
      });

      const status = await checkAccountInitialization(
        'OrderAccount1111111111111111111111111111111111',
        'orderAccount',
      );

      expect(status.initialized).toBe(true);
      expect(status.needsRent).toBe(false);
    });

    it('reports initialized accounts in preflight diagnostics without requiring rent', async () => {
      mockRpc.getAccountInfo.mockResolvedValue({
        data: Buffer.alloc(ACCOUNT_LAYOUTS.orderAccount.size),
        owner: 'Program111111111111111111111111111111111111111',
        lamports: 2_000_000n,
      });
      mockRpc.getBalance.mockResolvedValue({ value: 0n });

      const diagnostics = await runAccountInitPreflight({
        payer: 'Payer1111111111111111111111111111111111111111',
        accounts: ['orderAccount'],
      });

      expect(diagnostics.ok).toBe(true);
      expect(diagnostics.accounts[0].initialized).toBe(true);
      expect(diagnostics.estimatedRentLamports).toBe(0n);
    });
  });

  describe('preflight diagnostics', () => {
    it('surfaces estimated rent and payer identity', async () => {
      const payer = 'Payer1111111111111111111111111111111111111111';
      const expectedRent = await estimateAccountRent('orderAccount');

      const diagnostics: PreflightDiagnostics = await runAccountInitPreflight({
        payer,
        accounts: ['orderAccount'],
      });

      expect(diagnostics.ok).toBe(true);
      expect(diagnostics.payer).toBe(payer);
      expect(diagnostics.estimatedRentLamports).toBe(expectedRent.rentLamports);
      expect(diagnostics.accounts[0].accountSize).toBe(ACCOUNT_LAYOUTS.orderAccount.size);
    });

    it('aggregates rent across multiple accounts needing initialization', async () => {
      const orderRent: RentEstimate = await estimateAccountRent('orderAccount');
      const tokenRent: RentEstimate = await estimateAccountRent('tokenAccount');

      const diagnostics = await runAccountInitPreflight({
        payer: 'Payer1111111111111111111111111111111111111111',
        accounts: ['orderAccount', 'tokenAccount'],
      });

      expect(diagnostics.ok).toBe(true);
      expect(diagnostics.estimatedRentLamports).toBe(
        orderRent.rentLamports + tokenRent.rentLamports,
      );
    });
  });
});