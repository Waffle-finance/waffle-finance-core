import { ethers } from 'ethers';
import { Keypair } from '@stellar/stellar-sdk';
import {
  NETWORK_CONFIG,
  TESTNET_ESCROW_FACTORY_ABI,
  type NetworkMode,
} from './config/networks.js';

export type SignerCheckStatus = 'ready' | 'failed' | 'unavailable' | 'not_required';

export interface SignerReadinessCheck {
  chain: 'ethereum' | 'stellar' | 'relayer';
  name: string;
  status: SignerCheckStatus;
  code: string;
}

export interface SignerReadinessSnapshot {
  status: 'ready' | 'degraded';
  checkedAt: number | null;
  checks: SignerReadinessCheck[];
}

export interface SignerReadinessService {
  refresh(force?: boolean): Promise<SignerReadinessSnapshot>;
  snapshot(): SignerReadinessSnapshot;
}

interface EthereumReadinessProbe {
  getChainId(): Promise<number>;
  getContractCode(address: string): Promise<string>;
  isResolverAuthorized(address: string): Promise<boolean>;
  getNativeBalance(address: string): Promise<bigint>;
  getMaxFeePerGas(): Promise<bigint | null>;
}

interface StellarAccountReadiness {
  signers: Array<{ key: string; weight: number }>;
  mediumThreshold: number;
  nativeBalanceStroops: bigint;
  minimumBalanceStroops: bigint;
  baseFeeStroops: bigint;
}

interface StellarReadinessProbe {
  getNetworkPassphrase(): Promise<string>;
  getAccount(publicKey: string): Promise<StellarAccountReadiness | null>;
}

// This is a minimum fee floor; order handlers still validate each transaction's full cost.
const ETHEREUM_MINIMUM_WRITE_GAS = 100_000n;
const READINESS_CACHE_MS = 15_000;
const READINESS_TIMEOUT_MS = 5_000;

function check(
  chain: SignerReadinessCheck['chain'],
  name: string,
  status: SignerCheckStatus,
  code: string,
): SignerReadinessCheck {
  return { chain, name, status, code };
}

function unavailable(chain: SignerReadinessCheck['chain'], name: string): SignerReadinessCheck {
  return check(chain, name, 'unavailable', 'rpc_unavailable');
}

function withReadinessTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('readiness check timed out')), READINESS_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function inspectEthereumSigner(
  input: {
    address: string;
    factoryAddress: string;
    htlcBridgeAddress: string;
    expectedChainId: number;
    requireResolverRole: boolean;
    probe: EthereumReadinessProbe;
  },
): Promise<SignerReadinessCheck[]> {
  const checks: SignerReadinessCheck[] = [
    check('ethereum', 'signer_address', 'ready', 'derived'),
  ];

  let actualChainId: number;
  try {
    actualChainId = await input.probe.getChainId();
  } catch {
    return [...checks, unavailable('ethereum', 'chain_id')];
  }
  if (actualChainId !== input.expectedChainId) {
    return [
      ...checks,
      check('ethereum', 'chain_id', 'failed', 'chain_id_mismatch'),
    ];
  }
  checks.push(check('ethereum', 'chain_id', 'ready', 'matched'));

  try {
    const code = await input.probe.getContractCode(input.factoryAddress);
    if (!code || /^0x0*$/i.test(code)) {
      checks.push(check('ethereum', 'factory_contract', 'failed', 'contract_not_deployed'));
      return checks;
    }
    checks.push(check('ethereum', 'factory_contract', 'ready', 'deployed'));
  } catch {
    checks.push(unavailable('ethereum', 'factory_contract'));
    return checks;
  }

  try {
    const code = await input.probe.getContractCode(input.htlcBridgeAddress);
    if (!code || /^0x0*$/i.test(code)) {
      checks.push(check('ethereum', 'htlc_contract', 'failed', 'contract_not_deployed'));
      return checks;
    }
    checks.push(check('ethereum', 'htlc_contract', 'ready', 'deployed'));
  } catch {
    checks.push(unavailable('ethereum', 'htlc_contract'));
    return checks;
  }

  if (input.requireResolverRole) {
    try {
      const authorized = await input.probe.isResolverAuthorized(input.address);
      checks.push(
        authorized
          ? check('ethereum', 'resolver_role', 'ready', 'authorized')
          : check('ethereum', 'resolver_role', 'failed', 'resolver_not_authorized'),
      );
    } catch {
      checks.push(unavailable('ethereum', 'resolver_role'));
    }
  } else {
    checks.push(check('ethereum', 'resolver_role', 'not_required', 'role_not_required'));
  }

  let maxFeePerGas: bigint | null;
  let nativeBalance: bigint;
  try {
    [maxFeePerGas, nativeBalance] = await Promise.all([
      input.probe.getMaxFeePerGas(),
      input.probe.getNativeBalance(input.address),
    ]);
  } catch {
    checks.push(unavailable('ethereum', 'native_balance'));
    return checks;
  }
  if (maxFeePerGas === null || maxFeePerGas <= 0n) {
    checks.push(unavailable('ethereum', 'native_balance'));
    return checks;
  }

  const minimumBalance = maxFeePerGas * ETHEREUM_MINIMUM_WRITE_GAS;
  checks.push(
    nativeBalance >= minimumBalance
      ? check('ethereum', 'native_balance', 'ready', 'minimum_write_fee_available')
      : check('ethereum', 'native_balance', 'failed', 'insufficient_native_balance'),
  );
  return checks;
}

export async function inspectStellarSigner(
  input: {
    publicKey: string;
    expectedNetworkPassphrase: string;
    probe: StellarReadinessProbe;
  },
): Promise<SignerReadinessCheck[]> {
  const checks: SignerReadinessCheck[] = [
    check('stellar', 'signer_address', 'ready', 'derived'),
  ];

  let actualPassphrase: string;
  try {
    actualPassphrase = await input.probe.getNetworkPassphrase();
  } catch {
    return [...checks, unavailable('stellar', 'network_passphrase')];
  }
  if (actualPassphrase !== input.expectedNetworkPassphrase) {
    return [
      ...checks,
      check('stellar', 'network_passphrase', 'failed', 'network_mismatch'),
    ];
  }
  checks.push(check('stellar', 'network_passphrase', 'ready', 'matched'));

  let account: StellarAccountReadiness | null;
  try {
    account = await input.probe.getAccount(input.publicKey);
  } catch {
    checks.push(unavailable('stellar', 'account'));
    return checks;
  }
  if (!account) {
    checks.push(check('stellar', 'account', 'failed', 'signer_account_not_found'));
    return checks;
  }
  checks.push(check('stellar', 'account', 'ready', 'loaded'));

  const signer = account.signers.find((entry) => entry.key === input.publicKey);
  checks.push(
    signer && signer.weight >= account.mediumThreshold
      ? check('stellar', 'signer_permission', 'ready', 'medium_threshold_met')
      : check('stellar', 'signer_permission', 'failed', 'signer_weight_insufficient'),
  );

  const minimumBalance = account.minimumBalanceStroops + account.baseFeeStroops;
  checks.push(
    account.nativeBalanceStroops >= minimumBalance
      ? check('stellar', 'native_balance', 'ready', 'minimum_write_fee_available')
      : check('stellar', 'native_balance', 'failed', 'insufficient_native_balance'),
  );
  return checks;
}

function parseUnsignedInteger(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return undefined;
}

function parseStroops(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,7})?$/.test(value)) {
    return undefined;
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStellarAccount(value: unknown, root: Record<string, unknown>): StellarAccountReadiness | null {
  if (!isRecord(value) || !Array.isArray(value.signers) || !Array.isArray(value.balances)) {
    return null;
  }
  const thresholds = isRecord(value.thresholds) ? value.thresholds : undefined;
  const mediumThreshold = thresholds?.med_threshold;
  if (
    typeof mediumThreshold !== 'number' ||
    !Number.isInteger(mediumThreshold) ||
    mediumThreshold < 0 ||
    mediumThreshold > 255
  ) {
    return null;
  }

  const signers: StellarAccountReadiness['signers'] = [];
  for (const rawSigner of value.signers as unknown[]) {
    if (!isRecord(rawSigner) || typeof rawSigner.key !== 'string' ||
      typeof rawSigner.weight !== 'number' || !Number.isInteger(rawSigner.weight)) {
      return null;
    }
    if (rawSigner.weight < 0 || rawSigner.weight > 255) return null;
    signers.push({ key: rawSigner.key, weight: rawSigner.weight });
  }

  const nativeBalanceValue = (value.balances as unknown[]).find(
    (balance: unknown) => isRecord(balance) && balance.asset_type === 'native',
  );
  const nativeBalanceStroops = isRecord(nativeBalanceValue)
    ? parseStroops(nativeBalanceValue.balance)
    : undefined;
  const baseReserve = parseUnsignedInteger(root.base_reserve_in_stroops);
  const baseFee = parseUnsignedInteger(root.base_fee_in_stroops);
  const subentries = parseUnsignedInteger(value.subentry_count);
  const sponsoring = parseUnsignedInteger(value.num_sponsoring ?? 0);
  const sponsored = parseUnsignedInteger(value.num_sponsored ?? 0);
  if (
    nativeBalanceStroops === undefined ||
    baseReserve === undefined ||
    baseReserve === 0n ||
    baseFee === undefined ||
    baseFee === 0n ||
    subentries === undefined ||
    sponsoring === undefined ||
    sponsored === undefined
  ) {
    return null;
  }

  const reserveUnits = 2n + subentries + sponsoring - sponsored;
  const minimumBalanceStroops = (reserveUnits > 0n ? reserveUnits : 0n) * baseReserve;
  return {
    signers,
    mediumThreshold,
    nativeBalanceStroops,
    minimumBalanceStroops,
    baseFeeStroops: baseFee,
  };
}

async function fetchHorizonJson(url: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(READINESS_TIMEOUT_MS),
  });
  if (response.status === 404) return { status: 404, body: undefined };
  if (!response.ok) throw new Error('horizon request failed');
  return { status: response.status, body: await response.json() as unknown };
}

async function checkEthereum(
  config: {
    networkMode: NetworkMode;
    rpcUrl: string;
    privateKey: string;
    factoryAddress: string;
    htlcBridgeAddress: string;
  },
): Promise<SignerReadinessCheck[]> {
  let address: string;
  try {
    address = new ethers.Wallet(config.privateKey).address;
  } catch {
    return [check('ethereum', 'signer_address', 'failed', 'invalid_signer_key')];
  }

  let provider: ethers.JsonRpcProvider;
  try {
    provider = new ethers.JsonRpcProvider(config.rpcUrl);
  } catch {
    return [
      check('ethereum', 'signer_address', 'ready', 'derived'),
      unavailable('ethereum', 'chain_id'),
    ];
  }

  const factoryAddress = config.factoryAddress;
  const probe: EthereumReadinessProbe = {
    async getChainId() {
      return Number((await withReadinessTimeout(provider.getNetwork())).chainId);
    },
    getContractCode: (addressToCheck) =>
      withReadinessTimeout(provider.getCode(addressToCheck)),
    async isResolverAuthorized(signerAddress) {
      const contract = new ethers.Contract(
        factoryAddress,
        TESTNET_ESCROW_FACTORY_ABI,
        provider,
      );
      const result: unknown = await withReadinessTimeout(
        contract.getFunction('authorizedResolvers').staticCall(signerAddress),
      );
      if (typeof result !== 'boolean') throw new Error('invalid resolver authorization response');
      return result;
    },
    getNativeBalance: (signerAddress) =>
      withReadinessTimeout(provider.getBalance(signerAddress)),
    async getMaxFeePerGas() {
      const feeData = await withReadinessTimeout(provider.getFeeData());
      return feeData.maxFeePerGas !== null && feeData.maxFeePerGas > 0n
        ? feeData.maxFeePerGas
        : feeData.gasPrice;
    },
  };

  try {
    return await inspectEthereumSigner({
      address,
      factoryAddress,
      htlcBridgeAddress: config.htlcBridgeAddress,
      expectedChainId: NETWORK_CONFIG[config.networkMode].ethereum.chainId,
      requireResolverRole: config.networkMode === 'testnet',
      probe,
    });
  } finally {
    provider.destroy();
  }
}

async function checkStellar(
  config: {
    networkMode: NetworkMode;
    horizonUrl: string;
    secretKey: string;
  },
): Promise<SignerReadinessCheck[]> {
  let publicKey: string;
  try {
    publicKey = Keypair.fromSecret(config.secretKey).publicKey();
  } catch {
    return [check('stellar', 'signer_address', 'failed', 'invalid_signer_key')];
  }

  const rootUrl = `${config.horizonUrl.replace(/\/+$/, '')}/`;
  let root: Record<string, unknown> | undefined;

  return inspectStellarSigner({
    publicKey,
    expectedNetworkPassphrase: NETWORK_CONFIG[config.networkMode].stellar.networkPassphrase,
    probe: {
      async getNetworkPassphrase() {
        const response = await fetchHorizonJson(rootUrl);
        if (response.status !== 200 || !isRecord(response.body)) {
          throw new Error('invalid horizon root');
        }
        root = response.body;
        if (typeof root?.network_passphrase !== 'string') throw new Error('invalid network passphrase');
        return root.network_passphrase;
      },
      async getAccount() {
        if (!root) throw new Error('horizon root not loaded');
        const accountUrl = `${rootUrl}accounts/${encodeURIComponent(publicKey)}`;
        const response = await fetchHorizonJson(accountUrl);
        if (response.status === 404) return null;
        const account = parseStellarAccount(response.body, root);
        if (!account) throw new Error('invalid horizon account');
        return account;
      },
    },
  });
}

export function createSignerReadinessService(
  config: {
    networkMode: NetworkMode;
    ethereum: {
      rpcUrl: string;
      privateKey: string;
      factoryAddress: string;
      htlcBridgeAddress: string;
    };
    stellar: {
      horizonUrl: string;
      secretKey: string;
    };
  },
  now: () => number = Date.now,
): SignerReadinessService {
  let snapshot: SignerReadinessSnapshot = {
    status: 'degraded',
    checkedAt: null,
    checks: [check('relayer', 'signer_readiness', 'unavailable', 'not_checked')],
  };
  let inFlight: Promise<SignerReadinessSnapshot> | undefined;

  return {
    snapshot() {
      return { ...snapshot, checks: snapshot.checks.map((entry) => ({ ...entry })) };
    },
    async refresh(force = false) {
      if (
        inFlight ||
        (!force && snapshot.checkedAt !== null && now() - snapshot.checkedAt < READINESS_CACHE_MS)
      ) {
        return inFlight ?? this.snapshot();
      }

      inFlight = (async () => {
        let checks: SignerReadinessCheck[];
        try {
          checks = (await Promise.all([
            checkEthereum({
              networkMode: config.networkMode,
              rpcUrl: config.ethereum.rpcUrl,
              privateKey: config.ethereum.privateKey,
              factoryAddress: config.ethereum.factoryAddress,
              htlcBridgeAddress: config.ethereum.htlcBridgeAddress,
            }),
            checkStellar({
              networkMode: config.networkMode,
              horizonUrl: config.stellar.horizonUrl,
              secretKey: config.stellar.secretKey,
            }),
          ])).flat();
        } catch {
          checks = [check('relayer', 'signer_readiness', 'unavailable', 'readiness_check_failed')];
        }

        snapshot = {
          status: checks.every((entry) =>
            entry.status === 'ready' || entry.status === 'not_required',
          )
            ? 'ready'
            : 'degraded',
          checkedAt: now(),
          checks,
        };
        return this.snapshot();
      })().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
  };
}
