import { ethers, network } from "hardhat";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  formatStage,
  validateDeploymentLive,
  validateManifestStatic,
  type DeploymentManifest,
  type LiveReader,
  type StageResult,
} from "./validate-deployment-core";

/**
 * LIVE deployment validation CLI — on-chain verification, requires RPC.
 *
 *   validate:live:sepolia / validate:live:mainnet
 *
 * Verifies against the RPC endpoint: chain ID agreement, deployed bytecode
 * presence and recorded-hash agreement, escrow→registry linkage, and registry
 * ownership. Output lists every check as EXECUTED or NOT RUN; a live check
 * that could not run fails the stage, so a partial live pass can never be
 * mistaken for a complete verification.
 *
 * The offline stage is a SEPARATE mode that runs without network access and
 * is required before every deploy:
 *
 *   pnpm --filter @wafflefinance/contracts validate:static
 *
 * The stage logic lives in validate-deployment-core.ts and is unit-tested
 * against a mocked reader (test/validateDeployment.test.ts) — this file is
 * only the Hardhat CLI adapter around it.
 */

/** Resolve the manifest for the selected network, including legacy aliases. */
function readDeploymentArtifact(): DeploymentManifest | null {
  let artifactPath = path.resolve(__dirname, `../../deployments.${network.name}.json`);
  if (!fs.existsSync(artifactPath)) {
    const candidates =
      network.name === "sepolia"
        ? ["../../deployments.testnet.json"]
        : [`../../deployments.${network.name}.json`];
    for (const candidate of candidates) {
      const candidatePath = path.resolve(__dirname, candidate);
      if (fs.existsSync(candidatePath)) {
        artifactPath = candidatePath;
        break;
      }
    }
    if (!fs.existsSync(artifactPath)) return null;
  }
  return JSON.parse(fs.readFileSync(artifactPath, "utf8")) as DeploymentManifest;
}

/** Wrap ethers.provider as the core's LiveReader. */
function hardhatReader(): LiveReader {
  return {
    chainId: async () => Number((await ethers.provider.getNetwork()).chainId),
    getCode: (address: string) => ethers.provider.getCode(address),
    escrowResolverRegistry: async (escrowAddress: string) => {
      const escrow = await ethers.getContractAt("HTLCEscrow", escrowAddress);
      return (await escrow.resolverRegistry()) as string;
    },
    registryOwner: async (registryAddress: string) => {
      const registry = await ethers.getContractAt("ResolverRegistry", registryAddress);
      return (await registry.owner()) as string;
    },
  };
}

async function reportLive(result: StageResult): Promise<void> {
  console.log(formatStage(result));
  if (!result.ok) {
    console.error("\nLive validation failed (or a check could NOT RUN) — do not treat this deployment as verified.");
    process.exit(1);
  }
  console.log("\nLive on-chain validation passed.");
}

async function main(): Promise<void> {
  console.log(`\n=== WaffleFinance Deployment Validation ===`);
  console.log(`Network: ${network.name}`);
  console.log(`Mode:   LIVE (on-chain RPC reads)\n`);

  const artifact = readDeploymentArtifact();
  if (!artifact) {
    console.error(`No deployment artifact found for network '${network.name}'`);
    console.error(
      "Live mode requires a prior deploy:\n" +
        "  pnpm --filter @wafflefinance/contracts exec hardhat run scripts/deploy.ts --network <network>\n" +
      "The offline manifest gate (no RPC) is: pnpm --filter @wafflefinance/contracts validate:static"
    );
    process.exit(1);
  }

  console.log(`Validating deployment for: ${artifact.network}`);
  console.log(`Deployed at: ${artifact.deployedAt ?? "<unknown>"}\n`);

  const staticResult = validateManifestStatic(artifact);
  console.log(formatStage(staticResult));

  if (!staticResult.ok) {
    console.error("\nStatic validation failed — live on-chain checks were NOT run.");
    console.error("Run the offline gate first: pnpm --filter @wafflefinance/contracts validate:static");
    process.exit(1);
  }

  const liveResult = await validateDeploymentLive(
    artifact,
    hardhatReader(),
    (hex: string) => ethers.keccak256(hex)
  );
  await reportLive(liveResult);
}

main().catch((err: unknown) => {
  console.error("\nValidation failed with error:", err);
  process.exit(1);
});
