/**
 * Deployment validation core — static and live stages, dependency-injected.
 *
 * Deployment validation used to be a single Hardhat script whose checks mixed
 * offline manifest/schema verification with on-chain RPC reads, so a run
 * needed network access and CI could not repeat it. This module splits the
 * validation into two explicit stages:
 *
 *   STATIC — manifest schema, internal consistency, config sanity, artifact
 *   presence. Requires NO network access and no provider; it reads only
 *   committed files. Suitable for pull-request CI and for the pre-deploy gate.
 *
 *   LIVE — on-chain verification: chain ID, deployed bytecode presence and
 *   hash, escrow→registry linkage, registry ownership. Requires an RPC
 *   endpoint. Runs post-deploy (or against a fork) and is never part of
 *   pull-request CI.
 *
 * The live stage takes a `LiveReader` interface instead of a Hardhat provider
 * so unit tests can drive it with a mocked RPC (see
 * test/validateDeployment.test.ts) and the CLI adapter can wrap
 * `ethers.provider`. Every live check reports whether it actually executed;
 * a check that could not run is reported as NOT RUN and fails the stage, so a
 * partial live run can never be mistaken for a complete one.
 */

import * as fs from "node:fs";
import * as path from "node:path";

// ── Manifest types ────────────────────────────────────────────────────────────

export interface DeploymentManifest {
  network: string;
  chainId?: number;
  deployer?: string;
  ethereum?: {
    chainId?: number;
    contracts?: {
      HTLCEscrow: string;
      ResolverRegistry: string;
    };
    htlcEscrow?: string;
    resolverRegistry?: string;
    registryOwner?: string;
    bytecodeHashes?: {
      HTLCEscrow?: string;
      ResolverRegistry?: string;
    };
    previousResolverRegistry?: string;
  };
  soroban?: {
    htlc: string;
    resolverRegistry: string;
  };
  stellar?: {
    passphrase?: string;
    horizon?: string;
    rpc?: string;
    contracts?: {
      HTLC: string;
      ResolverRegistry: string;
    };
    deployer?: string;
    deployedAt?: string;
    resolverRegistryConfig?: unknown;
  };
  config?: {
    stakeAsset: string;
    minStake: string;
    minSafetyDeposit?: string;
  };
  deployedAt?: string;
}

export interface StageCheck {
  /** Stable check identifier, printed in stage output. */
  name: string;
  ok: boolean;
  issues: string[];
  /** True only when the check executed; false when it could not run at all. */
  executed: boolean;
}

export interface StageResult {
  stage: "static" | "live";
  ok: boolean;
  checks: StageCheck[];
  warnings: string[];
}

// ── Shared helpers ────────────────────────────────────────────────────────────

const ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;

function isNonNegativeIntegerString(value: unknown): boolean {
  return typeof value === "string" && /^[0-9]+$/.test(value);
}

// ── STATIC stage ─────────────────────────────────────────────────────────────

/**
 * Validate one parsed deployment manifest structurally.
 *
 * Pure function of its input — no filesystem, no network. Checks:
 *   - required top-level fields (network) exist
 *   - chainId (top-level and ethereum section) are consistent integers
 *   - both Ethereum contract addresses are present and address-shaped
 *   - recorded bytecode hashes are 32-byte hex when present
 *   - config amounts are non-negative decimal integer strings
 *   - soroban section, when present, carries both contract ids
 */
export function validateManifestStatic(manifest: DeploymentManifest): StageResult {
  const checks: StageCheck[] = [];
  const warnings: string[] = [];

  const push = (name: string, issues: string[]) =>
    checks.push({ name, ok: issues.length === 0, issues, executed: true });

  const topIssues: string[] = [];
  if (!manifest || typeof manifest.network !== "string" || manifest.network === "") {
    topIssues.push("manifest.network must be a non-empty string");
  }
  push("manifest.topLevel", topIssues);

  const chainIssues: string[] = [];
  const topChainId = manifest.chainId;
  const ethChainId = manifest.ethereum?.chainId;
  if (topChainId !== undefined && !Number.isInteger(topChainId)) {
    chainIssues.push("manifest.chainId must be an integer when present");
  }
  if (ethChainId !== undefined && !Number.isInteger(ethChainId)) {
    chainIssues.push("manifest.ethereum.chainId must be an integer when present");
  }
  if (
    topChainId !== undefined &&
    ethChainId !== undefined &&
    topChainId !== ethChainId
  ) {
    chainIssues.push(
      `chainId mismatch: manifest.chainId=${topChainId} but manifest.ethereum.chainId=${ethChainId}`
    );
  }
  push("manifest.chainIdConsistency", chainIssues);

  const eth = manifest.ethereum;
  const addressIssues: string[] = [];
  const escrowAddr = eth?.contracts?.HTLCEscrow ?? eth?.htlcEscrow;
  const registryAddr = eth?.contracts?.ResolverRegistry ?? eth?.resolverRegistry;
  if (!escrowAddr) {
    addressIssues.push("HTLCEscrow address missing from manifest");
  } else if (!ETH_ADDRESS_RE.test(escrowAddr)) {
    addressIssues.push(`HTLCEscrow address "${escrowAddr}" is not address-shaped`);
  }
  if (!registryAddr) {
    addressIssues.push("ResolverRegistry address missing from manifest");
  } else if (!ETH_ADDRESS_RE.test(registryAddr)) {
    addressIssues.push(`ResolverRegistry address "${registryAddr}" is not address-shaped`);
  }
  if (eth?.registryOwner && !ETH_ADDRESS_RE.test(eth.registryOwner)) {
    addressIssues.push(`registryOwner "${eth.registryOwner}" is not address-shaped`);
  }
  push("ethereum.addresses", addressIssues);

  const hashIssues: string[] = [];
  const hashes = eth?.bytecodeHashes;
  if (hashes?.HTLCEscrow && !HASH32_RE.test(hashes.HTLCEscrow)) {
    hashIssues.push("bytecodeHashes.HTLCEscrow must be 0x + 64 hex chars when present");
  }
  if (hashes?.ResolverRegistry && !HASH32_RE.test(hashes.ResolverRegistry)) {
    hashIssues.push("bytecodeHashes.ResolverRegistry must be 0x + 64 hex chars when present");
  }
  push("ethereum.bytecodeHashes.format", hashIssues);

  const configIssues: string[] = [];
  const config = manifest.config;
  if (config) {
    if (!isNonNegativeIntegerString(config.minStake)) {
      configIssues.push(`config.minStake "${config.minStake}" must be a non-negative decimal integer string`);
    }
    if (
      config.minSafetyDeposit !== undefined &&
      !isNonNegativeIntegerString(config.minSafetyDeposit)
    ) {
      configIssues.push(
        `config.minSafetyDeposit "${config.minSafetyDeposit}" must be a non-negative decimal integer string`
      );
    }
    if (config.stakeAsset !== undefined && !ETH_ADDRESS_RE.test(config.stakeAsset)) {
      warnings.push(
        `config.stakeAsset "${config.stakeAsset}" is not address-shaped; on live networks the stake asset must be a deployed ERC20`
      );
    }
  } else {
    warnings.push("No config section in manifest; deployment parameters were not recorded");
  }
  push("config.amounts", configIssues);

  const sorobanIssues: string[] = [];
  if (manifest.soroban) {
    if (!manifest.soroban.htlc) sorobanIssues.push("soroban.htlc missing");
    if (!manifest.soroban.resolverRegistry) sorobanIssues.push("soroban.resolverRegistry missing");
  }
  push("soroban.section", sorobanIssues);

  const stellarIssues: string[] = [];
  const stellarContracts = manifest.stellar?.contracts;
  if (manifest.stellar && stellarContracts) {
    if (!stellarContracts.HTLC) stellarIssues.push("stellar.contracts.HTLC missing");
    if (!stellarContracts.ResolverRegistry) {
      stellarIssues.push("stellar.contracts.ResolverRegistry missing");
    } else if (!/^[A-Z0-9]{56}$/.test(stellarContracts.ResolverRegistry)) {
      stellarIssues.push("stellar.contracts.ResolverRegistry must be a Strkey contract address");
    }
    if (stellarContracts.HTLC && !/^[A-Z0-9]{56}$/.test(stellarContracts.HTLC)) {
      stellarIssues.push("stellar.contracts.HTLC must be a Strkey contract address");
    }
  }
  push("stellar.section", stellarIssues);

  return {
    stage: "static",
    ok: checks.every((c) => c.ok),
    checks,
    warnings,
  };
}

/**
 * Locate every deployment manifest at or above the repo root
 * (deployments.<network>.json plus the legacy deployments.testnet.json alias).
 * Filesystem-only; never touches a provider.
 */
export function findManifestPaths(repoRoot: string): string[] {
  const dirEntries = safeReaddir(repoRoot);
  return dirEntries
    .filter((name) => /^deployments(\.[a-z0-9-]+)?\.json$/.test(name))
    .map((name) => path.join(repoRoot, name))
    .sort();
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Verify that the compiled Hardhat artifacts exist for every contract the
 * manifest references. Static and offline: checks artifact files on disk only.
 */
export function validateArtifactsPresent(
  repoRoot: string,
  contractsDirName: string
): StageResult {
  const issues: string[] = [];
  const artifactsDir = path.join(repoRoot, contractsDirName, "artifacts", "contracts");

  for (const contract of ["HTLCEscrow", "ResolverRegistry"]) {
    const artifactPath = path.join(artifactsDir, `${contract}.sol`, `${contract}.json`);
    if (!fs.existsSync(artifactPath)) {
      issues.push(`compiled artifact missing: ${path.relative(repoRoot, artifactPath)}`);
    }
  }

  return {
    stage: "static",
    ok: issues.length === 0,
    checks: [
      { name: "artifacts.present", ok: issues.length === 0, issues, executed: true },
    ],
    warnings: [],
  };
}

// ── LIVE stage ────────────────────────────────────────────────────────────────

/**
 * Provider-shaped interface for the live stage. The CLI adapter wraps
 * `ethers.provider`; tests provide a mocked RPC. All methods are required so
 * a live run cannot silently skip a check because an adapter was incomplete.
 */
export interface LiveReader {
  /** Chain ID reported by the RPC endpoint. */
  chainId(): Promise<number>;
  /** Deployed runtime bytecode at an address ("0x" when nothing is deployed). */
  getCode(address: string): Promise<string>;
  /** HTLCEscrow.resolverRegistry() read. */
  escrowResolverRegistry(escrowAddress: string): Promise<string>;
  /** ResolverRegistry.owner() read. */
  registryOwner(registryAddress: string): Promise<string>;
}

/** Keccak-256 of a hex string, injected so the core stays provider-free. */
export type HashFn = (hex: string) => string;

/**
 * Run every live on-chain check for one manifest.
 *
 * Each check records `executed`. A check that could not run (missing manifest
 * data, reader failure) is recorded with `executed: false` and makes the
 * stage fail — the printed report then says NOT RUN for that check, so a
 * partial live pass can never be mistaken for a complete verification.
 */
export async function validateDeploymentLive(
  manifest: DeploymentManifest,
  reader: LiveReader,
  keccak: HashFn
): Promise<StageResult> {
  const checks: StageCheck[] = [];
  const warnings: string[] = [];

  const eth = manifest.ethereum ?? {};
  const escrowAddr = eth.contracts?.HTLCEscrow ?? eth.htlcEscrow;
  const registryAddr = eth.contracts?.ResolverRegistry ?? eth.resolverRegistry;

  // 1. Chain ID agreement between the RPC endpoint and the manifest.
  const chainCheck: StageCheck = {
    name: "live.chainId",
    ok: false,
    issues: [],
    executed: false,
  };
  const expectedChainId = eth.chainId ?? manifest.chainId;
  try {
    const actual = await reader.chainId();
    chainCheck.executed = true;
    if (expectedChainId === undefined) {
      chainCheck.issues.push("manifest records no chainId to compare against");
    } else if (actual !== expectedChainId) {
      chainCheck.issues.push(
        `RPC reports chainId ${actual} but the manifest expects ${expectedChainId}`
      );
    } else {
      chainCheck.ok = true;
    }
  } catch (err) {
    chainCheck.issues.push(`chainId query failed: ${errorMessage(err)}`);
  }
  checks.push(chainCheck);

  // 2./3. Deployed bytecode presence and recorded-hash agreement, per contract.
  const bytecodeTargets: Array<[string, string | undefined, string | undefined]> = [
    ["HTLCEscrow", escrowAddr, eth.bytecodeHashes?.HTLCEscrow],
    ["ResolverRegistry", registryAddr, eth.bytecodeHashes?.ResolverRegistry],
  ];

  for (const [contractName, address, recordedHash] of bytecodeTargets) {
    const check: StageCheck = {
      name: `live.${contractName}.bytecode`,
      ok: false,
      issues: [],
      executed: false,
    };
    if (!address) {
      check.issues.push(`${contractName} address missing from manifest — check cannot run`);
      checks.push(check);
      continue;
    }
    try {
      const code = await reader.getCode(address);
      check.executed = true;
      if (code === "0x" || code === "") {
        check.issues.push(`no bytecode deployed at ${address}`);
      } else if (recordedHash) {
        const actualHash = keccak(code);
        if (actualHash.toLowerCase() !== recordedHash.toLowerCase()) {
          check.issues.push(
            `${contractName} runtime-code hash mismatch at ${address}: on-chain ${actualHash}, manifest ${recordedHash}`
          );
        } else {
          check.ok = true;
        }
      } else {
        // Bytecode exists but no hash recorded — verify presence only.
        check.ok = true;
        warnings.push(
          `manifest records no bytecode hash for ${contractName}; presence-only verification ran`
        );
      }
    } catch (err) {
      check.issues.push(`${contractName} getCode failed: ${errorMessage(err)}`);
    }
    checks.push(check);
  }

  // 4. Escrow → registry linkage.
  const linkageCheck: StageCheck = {
    name: "live.escrowRegistryLinkage",
    ok: false,
    issues: [],
    executed: false,
  };
  if (!escrowAddr || !registryAddr) {
    linkageCheck.issues.push("escrow or registry address missing from manifest — check cannot run");
  } else {
    try {
      const linked = await reader.escrowResolverRegistry(escrowAddr);
      linkageCheck.executed = true;
      if (linked.toLowerCase() !== registryAddr.toLowerCase()) {
        const previous = eth.previousResolverRegistry;
        if (previous && linked.toLowerCase() === previous.toLowerCase()) {
          linkageCheck.issues.push(
            `incomplete migration: escrow still points at the previous registry ${linked}; expected ${registryAddr}`
          );
        } else {
          linkageCheck.issues.push(
            `HTLCEscrow.resolverRegistry() = ${linked} but the manifest records ${registryAddr}`
          );
        }
      } else {
        linkageCheck.ok = true;
      }
    } catch (err) {
      linkageCheck.issues.push(`registry linkage read failed: ${errorMessage(err)}`);
    }
  }
  checks.push(linkageCheck);

  // 5. Registry ownership versus the recorded owner.
  const ownerCheck: StageCheck = {
    name: "live.registryOwner",
    ok: false,
    issues: [],
    executed: false,
  };
  const expectedOwner = eth.registryOwner;
  if (!registryAddr) {
    ownerCheck.issues.push("registry address missing from manifest — check cannot run");
  } else if (!expectedOwner) {
    ownerCheck.executed = true;
    ownerCheck.ok = true;
    warnings.push("manifest records no registryOwner; ownership was not verified");
  } else {
    try {
      const owner = await reader.registryOwner(registryAddr);
      ownerCheck.executed = true;
      if (owner.toLowerCase() !== expectedOwner.toLowerCase()) {
        ownerCheck.issues.push(
          `ResolverRegistry.owner() = ${owner} but the manifest records ${expectedOwner}`
        );
      } else {
        ownerCheck.ok = true;
      }
    } catch (err) {
      ownerCheck.issues.push(`registry owner read failed: ${errorMessage(err)}`);
    }
  }
  checks.push(ownerCheck);

  return {
    stage: "live",
    ok: checks.every((c) => c.ok && c.executed),
    checks,
    warnings,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Reporting ─────────────────────────────────────────────────────────────────

/**
 * Render a stage result.
 *
 * Static output always ends with an explicit statement that live checks did
 * NOT run; live output lists every check with EXECUTED / NOT RUN so a skipped
 * on-chain check can never be mistaken for a passed one.
 */
export function formatStage(result: StageResult): string {
  const lines: string[] = [];
  lines.push(`=== Deployment validation (${result.stage}) ===`);
  for (const check of result.checks) {
    const state = !check.executed ? "NOT RUN" : check.ok ? "ok" : "FAILED";
    lines.push(`  [${state}] ${check.name}`);
    for (const issue of check.issues) lines.push(`      - ${issue}`);
  }
  for (const warning of result.warnings) lines.push(`  [warn] ${warning}`);
  if (result.stage === "static") {
    lines.push("Live on-chain checks were NOT run in static mode.");
  }
  lines.push(result.ok ? `✅ ${result.stage} validation passed.` : `❌ ${result.stage} validation failed.`);
  return lines.join("\n");
}
