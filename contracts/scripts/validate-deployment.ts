import { ethers } from "hardhat";
import { network } from "hardhat";
import * as fs from "node:fs";
import * as path from "node:path";

interface DeploymentArtifact {
  network: string;
  chainId?: number;
  deployer?: string;
  solana?: {
    programId?: string;
    upgradeAuthority?: string;
    cluster?: string;
  };
  ethereum?: {
    chainId?: number;
    contracts?: {
      HTLCEscrow: string;
      ResolverRegistry: string;
    };
    htlcEscrow?: string;
    resolverRegistry?: string;
    // Optional migration metadata. When present, the validator enforces
    // consistency between the manifest and on-chain state.
    registryOwner?: string;
    bytecodeHashes?: {
      HTLCEscrow?: string;
      ResolverRegistry?: string;
    };
    // Registry that the escrow previously pointed at (pre-migration).
    previousResolverRegistry?: string;
  };
  soroban?: {
    htlc: string;
    resolverRegistry: string;
  };
  stellar?: {
    contracts?: {
      HTLC: string;
      ResolverRegistry: string;
    };
  };
  config?: {
    stakeAsset: string;
    minStake: string;
    minSafetyDeposit: string;
  };
  deployedAt?: string;
}

interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

interface ValidationOptions {
  dryRun: boolean;
  production: boolean;
  expectedUpgradeAuthority?: string;
}

function parseOptions(): ValidationOptions {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run") || process.env.DRY_RUN === "1";
  const production =
    args.includes("--production") ||
    process.env.PRODUCTION === "1" ||
    process.env.NODE_ENV === "production";

  let expectedUpgradeAuthority = process.env.SOLANA_UPGRADE_AUTHORITY;
  const authorityFlagIndex = args.findIndex(
    (arg) => arg === "--expected-upgrade-authority" || arg.startsWith("--expected-upgrade-authority=")
  );
  if (authorityFlagIndex !== -1) {
    const flag = args[authorityFlagIndex];
    if (flag.includes("=")) {
      expectedUpgradeAuthority = flag.split("=").slice(1).join("=");
    } else if (args[authorityFlagIndex + 1]) {
      expectedUpgradeAuthority = args[authorityFlagIndex + 1];
    }
  }

  return { dryRun, production, expectedUpgradeAuthority };
}

export interface SolanaProgramAccountInfo {
  programId: string;
  executable: boolean;
  upgradeAuthority: string | null;
}

export type SolanaAccountFetcher = (programId: string) => Promise<SolanaProgramAccountInfo | null>;

export function redactAuthority(authority: string | null | undefined): string {
  if (!authority) {
    return "none";
  }
  const trimmed = authority.trim();
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/**
 * Verifies a deployed Solana program's identity, executable status, and
 * upgrade authority against the expected policy.
 *
 * Production mode fails when the authority is missing, unexpected, or cannot
 * be verified. Non-production (testnet/devnet) runs downgrade authority
 * mismatches to warnings per the testnet exception policy documented in
 * docs/SOLANA_OPERATOR_GUIDE.md.
 */
export async function validateSolanaProgram(
  artifact: DeploymentArtifact,
  results: ValidationResult,
  options: { production: boolean; expectedUpgradeAuthority?: string },
  fetchAccount: SolanaAccountFetcher
): Promise<void> {
  const solana = artifact.solana;
  if (!solana || !solana.programId) {
    if (options.production) {
      results.errors.push("Missing Solana programId in deployment artifact");
      results.valid = false;
    } else {
      results.warnings.push("No Solana deployment found in artifact");
    }
    return;
  }

  const programId = solana.programId;
  console.log(`   Program ID: ${programId}`);

  const expectedAuthority = options.expectedUpgradeAuthority || solana.upgradeAuthority || null;

  let accountInfo: SolanaProgramAccountInfo | null = null;
  try {
    accountInfo = await fetchAccount(programId);
  } catch (err: any) {
    const message = `Failed to query Solana program ${programId}: ${err?.message ?? String(err)}`;
    if (options.production) {
      results.errors.push(message);
      results.valid = false;
    } else {
      results.warnings.push(message);
    }
    console.log(`   Upgrade authority: unverifiable`);
    return;
  }

  if (!accountInfo) {
    const message = `Solana program ${programId} not found on-chain`;
    if (options.production) {
      results.errors.push(message);
      results.valid = false;
    } else {
      results.warnings.push(message);
    }
    console.log(`   Upgrade authority: unverifiable`);
    return;
  }

  if (accountInfo.programId !== programId) {
    results.errors.push(
      `Solana program ID mismatch: on-chain ${accountInfo.programId}, expected ${programId}`
    );
    results.valid = false;
  }

  if (!accountInfo.executable) {
    const message = `Solana program ${programId} is not marked executable on-chain`;
    if (options.production) {
      results.errors.push(message);
      results.valid = false;
    } else {
      results.warnings.push(message);
    }
  }

  const actualAuthority = accountInfo.upgradeAuthority;
  console.log(
    `   Upgrade authority: ${redactAuthority(actualAuthority)} (expected ${redactAuthority(expectedAuthority)})`
  );

  if (!expectedAuthority) {
    const message =
      "No expected Solana upgrade authority provided; set --expected-upgrade-authority or SOLANA_UPGRADE_AUTHORITY";
    if (options.production) {
      results.errors.push(message);
      results.valid = false;
    } else {
      results.warnings.push(message);
    }
    return;
  }

  if (!actualAuthority) {
    const message = `Solana program ${programId} has no upgrade authority (expected ${redactAuthority(expectedAuthority)})`;
    if (options.production) {
      results.errors.push(message);
      results.valid = false;
    } else {
      results.warnings.push(`${message} [testnet exception]`);
    }
    return;
  }

  if (actualAuthority !== expectedAuthority) {
    const message = `Solana upgrade authority mismatch for ${programId}: on-chain ${redactAuthority(
      actualAuthority
    )}, expected ${redactAuthority(expectedAuthority)}`;
    if (options.production) {
      results.errors.push(message);
      results.valid = false;
    } else {
      results.warnings.push(`${message} [testnet exception]`);
    }
  }
}

async function fetchSolanaProgramAccount(programId: string): Promise<SolanaProgramAccountInfo | null> {
  const rpcUrl =
    process.env.SOLANA_RPC_URL ||
    process.env.ANCHOR_PROVIDER_URL ||
    "https://api.mainnet-beta.solana.com";

  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [programId, { encoding: "base64" }],
    }),
  });

  if (!response.ok) {
    throw new Error(`Solana RPC request failed with status ${response.status}`);
  }

  const payload = (await response.json()) as any;
  if (payload.error) {
    throw new Error(payload.error.message || JSON.stringify(payload.error));
  }

  const value = payload.result?.value;
  if (!value) {
    return null;
  }

  // Program account data layout (BPF Upgradeable Loader):
  // 0..4   enum tag (2 = Program)
  // 4..12  slot (u64)
  // 12     Option<Pubkey> upgrade authority tag
  // 13..45 upgrade authority pubkey when present
  const data: Buffer = Buffer.from(value.data?.[0] ?? "", "base64");
  let upgradeAuthority: string | null = null;
  if (data.length >= 45 && data[12] === 1) {
    upgradeAuthority = encodeBase58(data.subarray(13, 45));
  }

  return {
    programId,
    executable: Boolean(value.executable),
    upgradeAuthority,
  };
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const digits: number[] = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let result = "";
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) {
    result += BASE58_ALPHABET[0];
  }
  for (let i = digits.length - 1; i >= 0; i--) {
    result += BASE58_ALPHABET[digits[i]];
  }
  return result;
}

function readDeploymentArtifact(): DeploymentArtifact | null {
  let artifactPath = path.resolve(__dirname, `../../deployments.${network.name}.json`);
  if (!fs.existsSync(artifactPath)) {
    if (network.name === 'sepolia') {
      artifactPath = path.resolve(__dirname, `../../deployments.testnet.json`);
      if (!fs.existsSync(artifactPath)) {
        return null;
      }
    } else {
      return null;
    }
  }
  return JSON.parse(fs.readFileSync(artifactPath, "utf8")) as DeploymentArtifact;
}

function hashBytecode(code: string): string {
  return ethers.keccak256(code);
}

async function validateEthereumContracts(artifact: DeploymentArtifact, results: ValidationResult): Promise<void> {
  if (!artifact.ethereum) {
    results.warnings.push("No Ethereum deployment found in artifact");
    return;
  }

  const htlcEscrow = artifact.ethereum.contracts?.HTLCEscrow || artifact.ethereum.htlcEscrow;
  const resolverRegistry = artifact.ethereum.contracts?.ResolverRegistry || artifact.ethereum.resolverRegistry;

  if (!htlcEscrow || !resolverRegistry) {
    results.errors.push("Missing HTLCEscrow or ResolverRegistry address in artifact");
    results.valid = false;
    return;
  }

  // Verify HTLCEscrow contract exists and has correct interface
  try {
    const escrowCode = await ethers.provider.getCode(htlcEscrow);
    if (escrowCode === "0x") {
      results.errors.push(`HTLCEscrow contract not deployed at ${htlcEscrow}`);
      results.valid = false;
    } else {
      const expectedHash = artifact.ethereum.bytecodeHashes?.HTLCEscrow;
      if (expectedHash) {
        const actualHash = hashBytecode(escrowCode);
        if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
          results.errors.push(
            `HTLCEscrow bytecode hash mismatch at ${htlcEscrow}: on-chain ${actualHash}, manifest ${expectedHash}`
          );
          results.valid = false;
        }
      }

      // Verify the contract has expected interface
      const escrow = await ethers.getContractAt("HTLCEscrow", htlcEscrow);
      try {
        const onChainRegistry = await escrow.resolverRegistry();
        if (onChainRegistry.toLowerCase() !== resolverRegistry.toLowerCase()) {
          const previous = artifact.ethereum.previousResolverRegistry;
          if (previous && onChainRegistry.toLowerCase() === previous.toLowerCase()) {
            results.errors.push(
              `Incomplete migration: HTLCEscrow.resolverRegistry still points at old registry ${onChainRegistry}; expected new registry ${resolverRegistry}`
            );
          } else {
            results.errors.push(
              `HTLCEscrow.resolverRegistry = ${onChainRegistry} but expected ${resolverRegistry}`
            );
          }
          results.valid = false;
        }
      } catch {
        results.errors.push("HTLCEscrow does not have expected interface (missing resolverRegistry)");
        results.valid = false;
      }
    }
  } catch (err: any) {
    results.errors.push(`Failed to verify HTLCEscrow: ${err?.message ?? String(err)}`);
    results.valid = false;
  }

  // Verify ResolverRegistry contract exists
  try {
    const registryCode = await ethers.provider.getCode(resolverRegistry);
    if (registryCode === "0x") {
      results.errors.push(`ResolverRegistry contract not deployed at ${resolverRegistry}`);
      results.valid = false;
    } else {
      const expectedHash = artifact.ethereum.bytecodeHashes?.ResolverRegistry;
      if (expectedHash) {
        const actualHash = hashBytecode(registryCode);
        if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
          results.errors.push(
            `ResolverRegistry bytecode hash mismatch at ${resolverRegistry}: on-chain ${actualHash}, manifest ${expectedHash}`
          );
          results.valid = false;
        }
      }

      // Verify on-chain owner matches the manifest-recorded owner.
      const expectedOwner = artifact.ethereum.registryOwner;
      if (expectedOwner) {
        try {
          const registry = await ethers.getContractAt("ResolverRegistry", resolverRegistry);
          const onChainOwner = await registry.owner();
          if (onChainOwner.toLowerCase() !== expectedOwner.toLowerCase()) {
            results.errors.push(
              `ResolverRegistry.owner = ${onChainOwner} but manifest expects ${expectedOwner}`
            );
            results.valid = false;
          }
        } catch (err: any) {
          results.errors.push(
            `Failed to read ResolverRegistry.owner: ${err?.message ?? String(err)}`
          );
          results.valid = false;
        }
      } else {
        results.warnings.push(
          "No registryOwner recorded in manifest; ownership policy cannot be verified"
        );
      }
    }
  } catch (err: any) {
    results.errors.push(`Failed to verify ResolverRegistry: ${err?.message ?? String(err)}`);
    results.valid = false;
  }
}

async function validateDeploymentParameters(artifact: DeploymentArtifact, results: ValidationResult): Promise<void> {
  const config = artifact.stellar?.resolverRegistryConfig || artifact.config;
  if (!config) {
    results.warnings.push("No config section in deployment artifact");
    return;
  }

  const { stakeAsset, minStake } = config;
  const minSafetyDeposit = (config as any).minSafetyDeposit;

  // For Ethereum network validation, stake asset from stellar config is a Stellar asset, not an ETH address.
  // We should skip checking it as an ETH contract if it's from the stellar config.
  if (stakeAsset && artifact.config?.stakeAsset && stakeAsset !== ethers.ZeroAddress) {
    const code = await ethers.provider.getCode(stakeAsset);
    if (code === "0x") {
      results.warnings.push(`Stake asset ${stakeAsset} is not a contract on this network`);
    }
  } else if (artifact.config && stakeAsset === ethers.ZeroAddress) {
    results.warnings.push("Stake asset is zero address - native ETH staking may not be supported");
  }

  // Validate minStake is reasonable
  if (minStake && BigInt(minStake) < 0) {
    results.errors.push(`Invalid minStake value: ${minStake}`);
    results.valid = false;
  }

  // Validate minSafetyDeposit
  if (minSafetyDeposit && BigInt(minSafetyDeposit) < 0) {
    results.errors.push(`Invalid minSafetyDeposit value: ${minSafetyDeposit}`);
    results.valid = false;
  }
}

async function validateChainId(artifact: DeploymentArtifact, results: ValidationResult): Promise<void> {
  const providerNetwork = await ethers.provider.getNetwork();
  const actualChainId = Number(providerNetwork.chainId);
  const expectedChainId = artifact.ethereum?.chainId || artifact.chainId;

  if (expectedChainId && actualChainId !== expectedChainId) {
    results.errors.push(
      `Chain ID mismatch: RPC reports ${actualChainId}, but artifact expects ${expectedChainId}`
    );
    results.valid = false;
  }
}

async function main(): Promise<void> {
  const options = parseOptions();
  console.log("\n=== WaffleFinance Deployment Validation ===\n");
  if (options.dryRun) {
    console.log("Mode: DRY RUN (read-only, no transactions will be sent)\n");
  }

  const results: ValidationResult = { valid: true, errors: [], warnings: [] };

  const artifact = readDeploymentArtifact();
  if (!artifact) {
    console.error(`No deployment artifact found for network '${network.name}'`);
    console.error("Run deployment first: pnpm --filter @wafflefinance/contracts exec hardhat run scripts/deploy.ts --network <network>");
    process.exit(1);
  }

  console.log(`Validating deployment for: ${artifact.network}`);
  console.log(`Deployed at: ${artifact.deployedAt}`);

  // Verify chain ID
  console.log("\n1. Verifying chain ID...");
  await validateChainId(artifact, results);

  // Verify Ethereum contracts
  console.log("2. Verifying Ethereum contracts...");
  await validateEthereumContracts(artifact, results);

  // Validate deployment parameters
  console.log("3. Validating deployment parameters...");
  await validateDeploymentParameters(artifact, results);

  // Verify Solana program (program ID, executable status, upgrade authority)
  console.log("4. Verifying Solana program...");
  await validateSolanaProgram(
    artifact,
    results,
    {
      production: options.production,
      expectedUpgradeAuthority: options.expectedUpgradeAuthority,
    },
    fetchSolanaProgramAccount
  );

  // Print results
  console.log("\n=== Validation Results ===\n");

  if (results.errors.length > 0) {
    console.log("Errors:");
    for (const err of results.errors) {
      console.log(`  ❌ ${err}`);
    }
  }

  if (results.warnings.length > 0) {
    console.log("Warnings:");
    for (const warn of results.warnings) {
      console.log(`  ⚠️  ${warn}`);
    }
  }

  if (results.valid) {
    console.log("✅ All validations passed!");
    if (options.dryRun) {
      console.log("\nDry run complete. No transactions were sent.");
    } else {
      console.log("\nDeployment is ready for use.");
    }
  } else {
    console.log("\n❌ Validation failed. Fix errors before deploying.");
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("\nValidation failed with error:", err);
    process.exit(1);
  });
}