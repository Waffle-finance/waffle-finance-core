import * as fs from "node:fs";
import * as path from "node:path";
import {
  findManifestPaths,
  formatStage,
  validateArtifactsPresent,
  validateManifestStatic,
  type DeploymentManifest,
  type StageResult,
} from "./validate-deployment-core";

/**
 * Static deployment validation CLI — network-free by construction.
 *
 * Runs offline manifest/schema/artifact checks only:
 *   - every committed deployments.*.json manifest at the repo root passes
 *     structural validation (addresses, chainId consistency, amounts, hashes)
 *   - compiled Hardhat artifacts exist for the referenced contracts
 *
 * It performs NO RPC calls and NO provider reads: `--network hardhat` keeps
 * Hardhat local, and the script never touches ethers. It is suitable for
 * pull-request CI and is the required gate before any deploy. Live on-chain
 * verification is a separate, clearly labelled mode:
 *
 *   pnpm --filter @wafflefinance/contracts validate:live:sepolia   (needs RPC)
 *
 * The output states explicitly that live checks did NOT run, so a static pass
 * can never be mistaken for an on-chain verification.
 */

function main(): void {
  // contracts/scripts/../.. → repository root (where deployments.*.json live).
  const repoRoot = path.resolve(__dirname, "..", "..");

  const manifestPaths = findManifestPaths(repoRoot);
  if (manifestPaths.length === 0) {
    console.error(`No deployment manifests found under ${repoRoot}`);
    console.error("Static mode validates committed manifests; run a deploy first or add the manifest.");
    process.exit(1);
  }

  let allOk = true;

  for (const manifestPath of manifestPaths) {
    let manifest: DeploymentManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as DeploymentManifest;
    } catch (err) {
      console.error(`❌ ${path.basename(manifestPath)} is not valid JSON: ${String(err)}`);
      allOk = false;
      continue;
    }

    console.log(`\nValidating ${path.basename(manifestPath)} (network: ${manifest.network ?? "<missing>"})`);
    const result = validateManifestStatic(manifest);
    console.log(formatStage(result));
    if (!result.ok) allOk = false;
  }

  const artifacts = validateArtifactsPresent(repoRoot, "contracts");
  console.log(`\n${formatStage(artifacts)}`);
  if (!artifacts.ok) allOk = false;

  if (!allOk) {
    console.error("\n❌ Static deployment validation failed — fix the manifest/artifacts before deploying.");
    console.error("   Live on-chain checks were NOT run and must not be assumed to pass.");
    process.exit(1);
  }

  console.log("\n✅ Static deployment validation passed with NO network access.");
  console.log("   Live on-chain checks were NOT run in static mode.");
  console.log("   After deploying, verify on-chain (requires RPC):");
  console.log("     pnpm --filter @wafflefinance/contracts validate:live:sepolia");
  console.log("     pnpm --filter @wafflefinance/contracts validate:live:mainnet");
}

main();
