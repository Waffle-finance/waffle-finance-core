import { describe, expect, it, vi } from 'vitest';
import {
  inspectEthereumSigner,
  inspectStellarSigner,
} from '../src/signer-readiness.js';

function makeEthereumInput(overrides: {
  chainId?: () => Promise<number>;
  contractCode?: () => Promise<string>;
  authorized?: () => Promise<boolean>;
  balance?: () => Promise<bigint>;
  fee?: () => Promise<bigint | null>;
} = {}) {
  return {
    address: '0x0000000000000000000000000000000000000001',
    factoryAddress: '0x0000000000000000000000000000000000000002',
    htlcBridgeAddress: '0x0000000000000000000000000000000000000003',
    expectedChainId: 11155111,
    requireResolverRole: true,
    probe: {
      getChainId: overrides.chainId ?? vi.fn(async () => 11155111),
      getContractCode: overrides.contractCode ?? vi.fn(async () => '0x1234'),
      isResolverAuthorized: overrides.authorized ?? vi.fn(async () => true),
      getNativeBalance: overrides.balance ?? vi.fn(async () => 1_000_000_000_000_000n),
      getMaxFeePerGas: overrides.fee ?? vi.fn(async () => 1_000_000_000n),
    },
  };
}

function makeStellarInput(overrides: {
  passphrase?: () => Promise<string>;
  account?: () => Promise<{
    signers: Array<{ key: string; weight: number }>;
    mediumThreshold: number;
    nativeBalanceStroops: bigint;
    minimumBalanceStroops: bigint;
    baseFeeStroops: bigint;
  } | null>;
} = {}) {
  return {
    publicKey: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ2345',
    expectedNetworkPassphrase: 'Test SDF Network ; September 2015',
    probe: {
      getNetworkPassphrase:
        overrides.passphrase ??
        vi.fn(async () => 'Test SDF Network ; September 2015'),
      getAccount:
        overrides.account ??
        vi.fn(async () => ({
          signers: [{
            key: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ2345',
            weight: 1,
          }],
          mediumThreshold: 1,
          nativeBalanceStroops: 30_000_000n,
          minimumBalanceStroops: 20_000_000n,
          baseFeeStroops: 100n,
        })),
    },
  };
}

describe('Ethereum signer readiness', () => {
  it('blocks write readiness when the RPC reports the wrong chain', async () => {
    const checks = await inspectEthereumSigner(
      makeEthereumInput({ chainId: vi.fn(async () => 1) }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'chain_id',
      status: 'failed',
      code: 'chain_id_mismatch',
    }));
  });

  it('blocks write readiness when native balance cannot cover the minimum write fee', async () => {
    const checks = await inspectEthereumSigner(
      makeEthereumInput({ balance: vi.fn(async () => 1n) }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'native_balance',
      status: 'failed',
      code: 'insufficient_native_balance',
    }));
  });

  it('blocks write readiness when the signer lacks the resolver role', async () => {
    const checks = await inspectEthereumSigner(
      makeEthereumInput({ authorized: vi.fn(async () => false) }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'resolver_role',
      status: 'failed',
      code: 'resolver_not_authorized',
    }));
  });

  it('reports RPC failures as unavailable without exposing signer data', async () => {
    const privateKey = `0x${'a'.repeat(64)}`;
    const checks = await inspectEthereumSigner(
      makeEthereumInput({
        chainId: vi.fn(async () => {
          throw new Error(privateKey);
        }),
      }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'chain_id',
      status: 'unavailable',
      code: 'rpc_unavailable',
    }));
    expect(JSON.stringify(checks)).not.toContain(privateKey);
  });
});

describe('Stellar signer readiness', () => {
  it('blocks write readiness when Horizon is connected to the wrong network', async () => {
    const checks = await inspectStellarSigner(
      makeStellarInput({ passphrase: vi.fn(async () => 'Public Global Stellar Network ; September 2015') }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'network_passphrase',
      status: 'failed',
      code: 'network_mismatch',
    }));
  });

  it('blocks write readiness when the signer weight is below the medium threshold', async () => {
    const checks = await inspectStellarSigner(
      makeStellarInput({
        account: vi.fn(async () => ({
          signers: [{
            key: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ2345',
            weight: 1,
          }],
          mediumThreshold: 2,
          nativeBalanceStroops: 30_000_000n,
          minimumBalanceStroops: 20_000_000n,
          baseFeeStroops: 100n,
        })),
      }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'signer_permission',
      status: 'failed',
      code: 'signer_weight_insufficient',
    }));
  });

  it('blocks write readiness when the account cannot cover its reserve and fee', async () => {
    const checks = await inspectStellarSigner(
      makeStellarInput({
        account: vi.fn(async () => ({
          signers: [{
            key: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ2345',
            weight: 1,
          }],
          mediumThreshold: 1,
          nativeBalanceStroops: 20_000_000n,
          minimumBalanceStroops: 20_000_000n,
          baseFeeStroops: 100n,
        })),
      }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'native_balance',
      status: 'failed',
      code: 'insufficient_native_balance',
    }));
  });

  it('reports an unavailable Horizon account check as degraded', async () => {
    const checks = await inspectStellarSigner(
      makeStellarInput({
        account: vi.fn(async () => {
          throw new Error('RPC unavailable');
        }),
      }),
    );

    expect(checks).toContainEqual(expect.objectContaining({
      name: 'account',
      status: 'unavailable',
      code: 'rpc_unavailable',
    }));
  });
});
