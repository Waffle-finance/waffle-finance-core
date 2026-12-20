/**
 * Resolves EVM JSON-RPC URLs from environment variables.
 *
 * Priority (testnet): SEPOLIA_RPC_URL → ETHEREUM_RPC_URL → Infura (INFURA_API_KEY) → public fallback
 * Priority (mainnet): MAINNET_RPC_URL → ETHEREUM_RPC_URL → Infura (INFURA_API_KEY) → public fallback
 */

export type EvmNetworkMode = 'testnet' | 'mainnet';

const INFURA_SEPOLIA = 'https://sepolia.infura.io/v3';
const INFURA_MAINNET = 'https://mainnet.infura.io/v3';
const PUBLIC_SEPOLIA = 'https://ethereum-sepolia-rpc.publicnode.com';
const PUBLIC_MAINNET = 'https://ethereum-rpc.publicnode.com';

export function infuraRpcUrl(network: EvmNetworkMode, apiKey: string): string {
  const key = apiKey.trim();
  const base = network === 'mainnet' ? INFURA_MAINNET : INFURA_SEPOLIA;
  return `${base}/${key}`;
}

export function resolveEthereumRpcUrl(
  network: EvmNetworkMode,
  env: Record<string, string | undefined> = (typeof process !== 'undefined' ? process.env : {}) as Record<string, string | undefined>
): string {
  const infuraKey = env.INFURA_API_KEY?.trim();

  if (network === 'testnet') {
    return (
      env.SEPOLIA_RPC_URL?.trim() ||
      env.ETHEREUM_RPC_URL?.trim() ||
      (infuraKey ? infuraRpcUrl('testnet', infuraKey) : '') ||
      PUBLIC_SEPOLIA
    );
  }

  return (
    env.MAINNET_RPC_URL?.trim() ||
    env.ETHEREUM_RPC_URL?.trim() ||
    (infuraKey ? infuraRpcUrl('mainnet', infuraKey) : '') ||
    PUBLIC_MAINNET
  );
}

/**
 * Narrow, chain-specific RPC client factory interfaces.
 *
 * These interfaces exist so services (coordinator, relayer, resolver) can be
 * instantiated in tests with controlled fake clients instead of live RPC
 * credentials, without introducing a single cross-chain abstraction that hides
 * chain-specific semantics.
 *
 * Each interface is intentionally minimal: it exposes only the operations the
 * services actually need, while the returned client objects remain the native
 * provider clients so callers can still reach provider-specific methods.
 */

// ---------------------------------------------------------------------------
// Ethereum (EVM JSON-RPC)
// ---------------------------------------------------------------------------

/**
 * Minimal read-only Ethereum client surface used by services.
 * The concrete client is the native provider (e.g. ethers JsonRpcProvider),
 * so provider-specific methods remain available to callers.
 */
export interface EthereumReadClient {
  /** Returns the current block number. */
  getBlockNumber(): Promise<number>;
  /** Returns the chain id reported by the node. */
  getChainId(): Promise<number>;
  /** Returns the balance (in wei) for an address. */
  getBalance(address: string): Promise<bigint>;
  /** Executes a read-only contract call and returns raw return data. */
  call(transaction: { to?: string; data?: string; from?: string }): Promise<string>;
  /** Returns the code deployed at an address. */
  getCode(address: string): Promise<string>;
}

/**
 * Minimal event subscription surface used by services.
 */
export interface EthereumEventClient {
  /** Subscribes to new block headers; returns an unsubscribe function. */
  onBlock(listener: (blockNumber: number) => void): () => void;
  /** Queries logs matching a filter. */
  getLogs(filter: {
    address?: string | string[];
    fromBlock?: number | string;
    toBlock?: number | string;
    topics?: Array<string | string[] | null>;
  }): Promise<Array<{ address: string; topics: string[]; data: string; blockNumber: number; transactionHash: string; logIndex: number }>>;
}

/**
 * Minimal transaction submission surface used by services.
 */
export interface EthereumTransactionClient {
  /** Returns the transaction count (nonce) for an address. */
  getTransactionCount(address: string): Promise<number>;
  /** Returns the current gas price in wei. */
  getGasPrice(): Promise<bigint>;
  /** Broadcasts a signed raw transaction and returns its hash. */
  sendRawTransaction(signedTransaction: string): Promise<string>;
  /** Waits for a transaction to be mined; resolves with the receipt. */
  waitForTransaction(
    transactionHash: string,
    confirmations?: number
  ): Promise<{ status?: number; blockNumber?: number; transactionHash: string } | null>;
}

/**
 * Factory for Ethereum read clients.
 */
export interface EthereumReadClientFactory {
  create(options?: EthereumClientOptions): EthereumReadClient;
}

/**
 * Factory for Ethereum event clients.
 */
export interface EthereumEventClientFactory {
  create(options?: EthereumClientOptions): EthereumEventClient;
}

/**
 * Factory for Ethereum transaction clients.
 */
export interface EthereumTransactionClientFactory {
  create(options?: EthereumClientOptions): EthereumTransactionClient;
}

/**
 * Options accepted by Ethereum client factories. Production defaults preserve
 * the current client options and commitment settings.
 */
export interface EthereumClientOptions {
  /** JSON-RPC URL. Defaults to resolveEthereumRpcUrl(network, env). */
  rpcUrl?: string;
  /** Network mode used to resolve the default RPC URL. */
  network?: EvmNetworkMode;
  /** Environment used to resolve the default RPC URL. */
  env?: Record<string, string | undefined>;
  /** Commitment level for reads (e.g. 'latest', 'safe', 'finalized'). */
  commitment?: 'latest' | 'safe' | 'finalized' | 'pending';
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** Maximum number of retries for transient failures. */
  maxRetries?: number;
}

// ---------------------------------------------------------------------------
// Solana
// ---------------------------------------------------------------------------

/**
 * Minimal Solana connection surface used by services.
 * The concrete client is the native Connection, so provider-specific methods
 * remain available to callers.
 */
export interface SolanaConnectionClient {
  /** Returns the current slot. */
  getSlot(commitment?: SolanaCommitment): Promise<number>;
  /** Returns the balance (in lamports) for a public key. */
  getBalance(publicKey: string, commitment?: SolanaCommitment): Promise<number>;
  /** Returns the latest blockhash. */
  getLatestBlockhash(commitment?: SolanaCommitment): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  /** Sends a signed raw transaction and returns its signature. */
  sendRawTransaction(rawTransaction: string | Uint8Array, options?: { skipPreflight?: boolean; preflightCommitment?: SolanaCommitment }): Promise<string>;
  /** Confirms a transaction signature. */
  confirmTransaction(signature: string, commitment?: SolanaCommitment): Promise<{ value: { err: unknown } }>;
}

export type SolanaCommitment = 'processed' | 'confirmed' | 'finalized';

/**
 * Factory for Solana connection clients.
 */
export interface SolanaConnectionFactory {
  create(options?: SolanaConnectionOptions): SolanaConnectionClient;
}

/**
 * Options accepted by the Solana connection factory. Production defaults
 * preserve the current commitment settings.
 */
export interface SolanaConnectionOptions {
  /** RPC endpoint URL. Defaults to SOLANA_RPC_URL or the public endpoint. */
  rpcUrl?: string;
  /** Environment used to resolve the default RPC URL. */
  env?: Record<string, string | undefined>;
  /** Commitment level. Defaults to 'confirmed'. */
  commitment?: SolanaCommitment;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Soroban (Stellar)
// ---------------------------------------------------------------------------

/**
 * Minimal Soroban RPC surface used by services.
 * The concrete client is the native SorobanRpc server, so provider-specific
 * methods remain available to callers.
 */
export interface SorobanRpcClient {
  /** Returns the current ledger sequence. */
  getLatestLedger(): Promise<{ sequence: number; id: string; protocolVersion?: number }>;
  /** Simulates a transaction and returns the simulation result. */
  simulateTransaction(transaction: string | Record<string, unknown>): Promise<{ results?: unknown[]; error?: string; latestLedger?: number }>;
  /** Submits a signed transaction to the network. */
  sendTransaction(transaction: string | Record<string, unknown>): Promise<{ status: string; hash: string; errorResultXdr?: string }>;
  /** Polls the status of a submitted transaction. */
  getTransaction(hash: string): Promise<{ status: string; ledger?: number; resultXdr?: string }>;
  /** Returns contract data for a ledger key. */
  getLedgerEntries(keys: string[]): Promise<{ entries?: unknown[]; latestLedger?: number }>;
}

/**
 * Factory for Soroban RPC clients.
 */
export interface SorobanRpcClientFactory {
  create(options?: SorobanRpcOptions): SorobanRpcClient;
}

/**
 * Options accepted by the Soroban RPC factory. Production defaults preserve
 * the current client options.
 */
export interface SorobanRpcOptions {
  /** Soroban RPC URL. Defaults to SOROBAN_RPC_URL or the network default. */
  rpcUrl?: string;
  /** Network passphrase used for transaction signing/verification. */
  networkPassphrase?: string;
  /** Environment used to resolve the default RPC URL. */
  env?: Record<string, string | undefined>;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** Whether to allow HTTP (non-TLS) endpoints. Defaults to false. */
  allowHttp?: boolean;
}

// ---------------------------------------------------------------------------
// Aggregate injection bundle
// ---------------------------------------------------------------------------

/**
 * Bundle of per-chain factories that services may accept for injection.
 * All fields are optional so services can fall back to production defaults
 * for chains they do not need to override in tests.
 */
export interface RpcClientFactories {
  ethereumRead?: EthereumReadClientFactory;
  ethereumEvents?: EthereumEventClientFactory;
  ethereumTransactions?: EthereumTransactionClientFactory;
  solana?: SolanaConnectionFactory;
  soroban?: SorobanRpcClientFactory;
}

/**
 * Resolves the effective Ethereum RPC URL for a set of client options,
 * preserving the existing environment-based resolution order.
 */
export function resolveEthereumClientRpcUrl(options: EthereumClientOptions = {}): string {
  if (options.rpcUrl?.trim()) {
    return options.rpcUrl.trim();
  }
  return resolveEthereumRpcUrl(options.network ?? 'testnet', options.env);
}

/**
 * Resolves the effective Solana RPC URL, preserving the existing default.
 */
export function resolveSolanaRpcUrl(
  env: Record<string, string | undefined> = (typeof process !== 'undefined' ? process.env : {}) as Record<string, string | undefined>
): string {
  return env.SOLANA_RPC_URL?.trim() || 'https://api.mainnet-beta.solana.com';
}

/**
 * Resolves the effective Soroban RPC URL, preserving the existing default.
 */
export function resolveSorobanRpcUrl(
  env: Record<string, string | undefined> = (typeof process !== 'undefined' ? process.env : {}) as Record<string, string | undefined>
): string {
  return env.SOROBAN_RPC_URL?.trim() || 'https://soroban-testnet.stellar.org';
}