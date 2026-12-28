import { createPublicClient, http, toFunctionSelector } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Contract, Keypair, StrKey, rpc } from "@stellar/stellar-sdk";
import type { Logger } from "pino";
import type { ResolverConfig } from "./config.js";
import {
  validateCrossFieldConfig,
  formatConfigIssues,
  type ConfigIssue,
} from "../../shared/configValidation.js";

/**
 * Strict startup validation for the resolver daemon.
 *
 * This module is deliberately isolated from runtime logic: it never starts
 * an event listener or any long-running service. It performs cheap, single-run
 * checks so that bad credentials, wrong chain ids, or unreachable / mismatched
 * RPC endpoints fail fast *before* any listener attaches.
 *
 * Security: private key material is never included in error messages or logs.
 * Errors report *which* value is invalid and *how*, never *what* it was. RPC
 * URLs are reduced to their origin so embedded API keys never leak.
 */

/** Thrown when the resolver environment / config is invalid. */
export class ConfigValidationError extends Error {
  /** Structured field/reason list. Never contains secret values. */
  readonly issues: ConfigIssue[];

  constructor(message: string, issues: ConfigIssue[] = []) {
    super(message);
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reduce an RPC URL to its origin (scheme + host) so any embedded credentials
 * — e.g. an Infura project key in the path — are not leaked in error messages.
 */
function redactUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "<configured RPC endpoint>";
  }
}

/**
 * Validate a Stellar Ed25519 secret seed (an `S...` StrKey).
 *
 * @returns the derived public key (`G...`), which is safe to log.
 * @throws ConfigValidationError if the seed is malformed. The secret is never
 *         echoed back in the error.
 */
export function validateStellarSecret(
  secret: string,
  label = "RESOLVER_STELLAR_SECRET"
): string {
  if (!StrKey.isValidEd25519SecretSeed(secret)) {
    throw new ConfigValidationError(
      `${label} is not a valid Stellar Ed25519 secret seed ` +
        `(expected an 'S...' StrKey). The provided value is not logged.`
    );
  }
  try {
    return Keypair.fromSecret(secret).publicKey();
  } catch {
    throw new ConfigValidationError(
      `${label} could not be parsed into a Stellar keypair. The value is not logged.`
    );
  }
}

/**
 * Validate a 0x-prefixed 32-byte secp256k1 private key.
 *
 * @returns the derived checksummed account address, which is safe to log.
 * @throws ConfigValidationError if the key is malformed or unusable. The key
 *         is never echoed back in the error.
 */
export function validateEthereumPrivateKey(
  key: string,
  label = "RESOLVER_ETH_PRIVATE_KEY"
): `0x${string}` {
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new ConfigValidationError(
      `${label} must be a 0x-prefixed 32-byte hex private key. The provided value is not logged.`
    );
  }
  try {
    return privateKeyToAccount(key as `0x${string}`).address;
  } catch {
    throw new ConfigValidationError(
      `${label} is not a usable secp256k1 private key. The value is not logged.`
    );
  }
}

/** Probe the chain id reported by an Ethereum JSON-RPC endpoint. */
export type EthereumChainIdProbe = (rpcUrl: string) => Promise<number>;
/** Probe the network passphrase reported by a Soroban RPC endpoint. */
export type SorobanPassphraseProbe = (rpcUrl: string) => Promise<string>;
export type EthereumContractKind = "htlc" | "registry";
export type EthereumContractProbe = (
  rpcUrl: string,
  address: `0x${string}`,
  kind: EthereumContractKind
) => Promise<void>;
export type SorobanContractProbe = (
  rpcUrl: string,
  contractId: string
) => Promise<void>;

async function defaultGetEthereumChainId(rpcUrl: string): Promise<number> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  return client.getChainId();
}

async function defaultGetSorobanPassphrase(rpcUrl: string): Promise<string> {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  const network = await server.getNetwork();
  return network.passphrase;
}

async function defaultEthereumContractProbe(
  rpcUrl: string,
  address: `0x${string}`,
  kind: EthereumContractKind
): Promise<void> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  let bytecode: string | undefined;
  try {
    bytecode = await client.getBytecode({ address });
  } catch (err) {
    throw new ConfigValidationError(
      `Could not inspect Ethereum ${kind} contract ${address} at ${redactUrl(rpcUrl)}: ${errMessage(err)}`
    );
  }
  if (!bytecode || bytecode === "0x") {
    throw new ConfigValidationError(
      `Ethereum ${kind} contract ${address} has no deployed code at ${redactUrl(rpcUrl)}; configured address is missing or belongs to another network`
    );
  }

  const signatures =
    kind === "htlc"
      ? [
          "createOrder(address,address,address,uint256,uint256,bytes32,uint64)",
          "claimOrder(uint256,bytes)",
          "refundOrder(uint256)",
          "getOrder(uint256)",
        ]
      : ["get(address)", "minStake()"];
  const normalized = bytecode.toLowerCase();
  const missing = signatures.filter(
    (signature) => !normalized.includes(toFunctionSelector(signature).slice(2).toLowerCase())
  );
  if (missing.length > 0) {
    throw new ConfigValidationError(
      `Ethereum ${kind} contract ${address} at ${redactUrl(rpcUrl)} is incompatible: missing documented method selector(s) ${missing.join(", ")}`
    );
  }
}

async function defaultSorobanContractProbe(
  rpcUrl: string,
  contractId: string
): Promise<void> {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  try {
    const key = new Contract(contractId).getFootprint();
    const result = await server.getLedgerEntries(key);
    if (!result.entries || result.entries.length === 0) {
      throw new ConfigValidationError(
        `Soroban HTLC contract ${contractId} was not found at ${redactUrl(rpcUrl)}`
      );
    }
  } catch (err) {
    if (err instanceof ConfigValidationError) throw err;
    throw new ConfigValidationError(
      `Could not inspect Soroban HTLC contract ${contractId} at ${redactUrl(rpcUrl)}: ${errMessage(err)}`
    );
  }
}

/**
 * Verify the Ethereum RPC endpoint is reachable and reports the chain id the
 * resolver expects for the active NETWORK_MODE.
 */
export async function assertEthereumChainId(
  rpcUrl: string,
  expectedChainId: number,
  getChainId: EthereumChainIdProbe = defaultGetEthereumChainId
): Promise<void> {
  let actual: number;
  try {
    actual = await getChainId(rpcUrl);
  } catch (err) {
    throw new ConfigValidationError(
      `Could not reach Ethereum RPC at ${redactUrl(rpcUrl)} to verify chain id: ${errMessage(err)}`
    );
  }
  if (actual !== expectedChainId) {
    throw new ConfigValidationError(
      `Ethereum RPC chain id mismatch: endpoint ${redactUrl(rpcUrl)} reports chain ${actual}, ` +
        `but NETWORK_MODE expects chain ${expectedChainId}. Point RESOLVER at an RPC for the correct network.`
    );
  }
}

/**
 * Verify the Soroban RPC endpoint is reachable and serves the network whose
 * passphrase the resolver expects for the active NETWORK_MODE.
 */
export async function assertSorobanReachable(
  rpcUrl: string,
  expectedPassphrase: string,
  getPassphrase: SorobanPassphraseProbe = defaultGetSorobanPassphrase
): Promise<void> {
  let actual: string;
  try {
    actual = await getPassphrase(rpcUrl);
  } catch (err) {
    throw new ConfigValidationError(
      `Could not reach Soroban RPC at ${redactUrl(rpcUrl)}: ${errMessage(err)}`
    );
  }
  if (actual !== expectedPassphrase) {
    throw new ConfigValidationError(
      `Soroban RPC network mismatch: endpoint ${redactUrl(rpcUrl)} reports passphrase ` +
        `"${actual}", but NETWORK_MODE expects "${expectedPassphrase}". ` +
        `Point RESOLVER at a Soroban RPC for the correct network.`
    );
  }
}

export interface ValidateOptions {
  /**
   * When true (default) the validator performs network round-trips to confirm
   * the Ethereum chain id and Soroban network passphrase. Set to false for
   * dry-run / offline checks (e.g. tests) that should not require live RPC.
   */
  checkConnectivity?: boolean;
  /** Optional logger for progress messages. Only public material is logged. */
  logger?: Pick<Logger, "info">;
  /** Overrideable probes — primarily for testing without live RPC. */
  ethereumChainIdProbe?: EthereumChainIdProbe;
  sorobanPassphraseProbe?: SorobanPassphraseProbe;
  /** Overrideable EVM deployed-code/interface probes. */
  ethereumContractProbe?: EthereumContractProbe;
  /** Overrideable Soroban contract-instance probes. */
  sorobanContractProbe?: SorobanContractProbe;
}

/**
 * Validate the full resolver config before any listeners are bootstrapped.
 *
 * Order: cheap, synchronous key-material checks first (so malformed secrets
 * fail instantly and offline), then optional network/endpoint consistency
 * checks. Secrets are optional — the reference resolver runs observe-only when
 * they are absent — but when present they must be well-formed.
 */
export async function validateResolverConfig(
  cfg: ResolverConfig,
  opts: ValidateOptions = {}
): Promise<void> {
  const { checkConnectivity = true, logger } = opts;

  // 0. Cross-field constraints (network mode vs chain id, required addresses,
  //    secret formats). Runs first, offline, and aggregates every problem so
  //    operators can fix them in one pass. Secrets are never echoed.
  const issues = validateCrossFieldConfig({
    networkMode: cfg.networkMode,
    ethereum: {
      chainId: cfg.ethereum.chainId,
      rpcUrl: cfg.ethereum.rpcUrl,
      resolverPrivateKey: cfg.ethereum.resolverPrivateKey,
      resolverAddress: cfg.ethereum.resolverAddress,
      escrowAddress: cfg.ethereum.escrowAddress,
    },
    soroban: {
      rpcUrl: cfg.soroban.rpcUrl,
      networkPassphrase: cfg.soroban.networkPassphrase,
      resolverSecret: cfg.soroban.resolverSecret,
      resolverAddress: cfg.soroban.resolverAddress,
    },
  });
  if (issues.length > 0) {
    throw new ConfigValidationError(formatConfigIssues(issues), issues);
  }

  // 1. Synchronous key-material validation. Always runs; never touches network.
  if (cfg.ethereum.resolverPrivateKey) {
    const address = validateEthereumPrivateKey(cfg.ethereum.resolverPrivateKey);
    logger?.info({ resolverAddress: address }, "Ethereum resolver key validated");
  }
  if (cfg.soroban.resolverSecret) {
    const publicKey = validateStellarSecret(cfg.soroban.resolverSecret);
    logger?.info({ stellarPublicKey: publicKey }, "Stellar resolver secret validated");
  }

  // 2. Execution-mode flags. These are non-secret booleans; validate their
  //    shape defensively (config may come from untyped env parsing) and emit
  //    clear diagnostics so operators can confirm the active mode at startup.
  const safeMode = validateModeFlag(cfg.safeMode, "RESOLVER_SAFE_MODE");
  const dryRun = validateModeFlag(cfg.dryRun, "RESOLVER_DRY_RUN");

  if (safeMode) {
    logger?.info(
      { safeMode: true, dryRun },
      "Resolver safe mode enabled: all on-chain writes (settlement submissions) are disabled; observation continues"
    );
  }
  if (dryRun) {
    logger?.info(
      { safeMode, dryRun: true },
      "Resolver dry-run mode enabled: candidate decisions are evaluated but no transaction is signed or broadcast"
    );
  }
  if (!safeMode && !dryRun) {
    logger?.info({ safeMode: false, dryRun: false }, "Resolver write mode enabled");
  }

  // 3. Network / endpoint consistency. Optional so dry-runs stay offline.
  //    In dry-run mode connectivity checks are skipped by default so operators
  //    can validate configuration without live RPC access; an explicit
  //    `checkConnectivity: true` still forces the probes.
  const shouldCheckConnectivity =
    opts.checkConnectivity ?? (dryRun ? false : true);
  if (shouldCheckConnectivity) {
    await assertEthereumChainId(
      cfg.ethereum.rpcUrl,
      cfg.ethereum.chainId,
      opts.ethereumChainIdProbe
    );
    logger?.info({ chainId: cfg.ethereum.chainId }, "Ethereum RPC chain id verified");

    await assertSorobanReachable(
      cfg.soroban.rpcUrl,
      cfg.soroban.networkPassphrase,
      opts.sorobanPassphraseProbe
    );
    logger?.info(
      { networkPassphrase: cfg.soroban.networkPassphrase },
      "Soroban RPC connectivity verified"
    );

    const ethereumContractProbe = opts.ethereumContractProbe ?? defaultEthereumContractProbe;
    if (cfg.ethereum.htlcEscrow) {
      await ethereumContractProbe(
        cfg.ethereum.rpcUrl,
        cfg.ethereum.htlcEscrow,
        "htlc"
      );
      logger?.info(
        { contract: cfg.ethereum.htlcEscrow },
        "Ethereum HTLC contract surface verified"
      );
    }
    if (cfg.ethereum.resolverRegistry) {
      await ethereumContractProbe(
        cfg.ethereum.rpcUrl,
        cfg.ethereum.resolverRegistry,
        "registry"
      );
      logger?.info(
        { contract: cfg.ethereum.resolverRegistry },
        "Ethereum resolver registry contract surface verified"
      );
    }

    if (cfg.soroban.htlc) {
      const sorobanContractProbe =
        opts.sorobanContractProbe ?? defaultSorobanContractProbe;
      await sorobanContractProbe(cfg.soroban.rpcUrl, cfg.soroban.htlc);
      logger?.info(
        { contract: cfg.soroban.htlc },
        "Soroban HTLC contract instance found"
      );
    }
  } else if (dryRun) {
    logger?.info(
      { dryRun: true },
      "Skipping RPC connectivity checks in dry-run mode (set checkConnectivity to override)"
    );
  }
}

/**
 * Validate a boolean execution-mode flag. Accepts only real booleans or the
 * strings "true"/"false" (case-insensitive) so misconfigured env values fail
 * fast instead of silently coercing to a truthy/falsy value.
 *
 * @throws ConfigValidationError if the value is not a recognized boolean.
 */
function validateModeFlag(value: unknown, label: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false" || normalized === "") return false;
  }
  throw new ConfigValidationError(
    `${label} must be a boolean ("true" or "false"). The provided value is not logged.`
  );
}
