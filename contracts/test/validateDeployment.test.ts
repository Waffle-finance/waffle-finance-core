/**
 * Unit tests for scripts/validate-deployment-core.ts
 *
 * These tests run entirely in-process — no Hardhat network, no RPC calls.
 * They verify the static/live stage separation:
 *
 *   1. STATIC manifest validation is a pure function of the parsed manifest:
 *      missing addresses, chainId inconsistencies, malformed amounts, and
 *      badly shaped bytecode hashes each produce named failures while valid
 *      manifests pass. No provider is constructed anywhere in this file.
 *
 *   2. LIVE validation is driven by a mocked LiveReader (a scripted RPC): a
 *      healthy chain passes, each failure mode (wrong chainId, missing
 *      bytecode, hash mismatch, wrong registry linkage, wrong owner) fails
 *      the stage with a message naming the check, and a reader that throws
 *      marks the check NOT RUN — the stage fails so a partial live pass can
 *      never be mistaken for a complete verification.
 *
 *   3. Reporting: static output states live checks did not run; live output
 *      prints EXECUTED / NOT RUN per check.
 *
 * Run locally with:  pnpm --filter @wafflefinance/contracts test:validate
 */

import { expect } from "chai";
import {
  formatStage,
  validateManifestStatic,
  validateDeploymentLive,
  type DeploymentManifest,
  type LiveReader,
} from "../scripts/validate-deployment-core";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ESCROW = "0x" + "1".repeat(40);
const REGISTRY = "0x" + "2".repeat(40);
const OWNER = "0x" + "3".repeat(40);
const STAKE_ASSET = "0x" + "4".repeat(40);

function validManifest(): DeploymentManifest {
  return {
    network: "sepolia",
    chainId: 11155111,
    ethereum: {
      chainId: 11155111,
      contracts: {
        HTLCEscrow: ESCROW,
        ResolverRegistry: REGISTRY,
      },
      registryOwner: OWNER,
      bytecodeHashes: {
        HTLCEscrow: "0x" + "ab".repeat(32),
        ResolverRegistry: "0x" + "cd".repeat(32),
      },
    },
    config: {
      stakeAsset: STAKE_ASSET,
      minStake: "100000000000000000000",
      minSafetyDeposit: "1000000000000000",
    },
    deployedAt: "2024-01-01T00:00:00.000Z",
  };
}

/** Mocked RPC reader — scripted responses plus failure injection. */
function mockReader(overrides: Partial<Record<keyof LiveReader, unknown>> = {}): LiveReader {
  const defaults: LiveReader = {
    chainId: async () => 11155111,
    getCode: async (_address: string) => "0x6080604052deadbeef",
    escrowResolverRegistry: async (_escrowAddress: string) => REGISTRY,
    registryOwner: async (_registryAddress: string) => OWNER,
  };
  return { ...defaults, ...(overrides as Partial<LiveReader>) };
}

/** Deterministic stand-in for ethers.keccak256. */
const fakeKeccak = (hex: string) => `0x${"ff".repeat(31)}${hex.length % 16}`;

// ─── STATIC stage ────────────────────────────────────────────────────────────

describe("validateManifestStatic — valid manifests", () => {
  it("passes a fully populated manifest", () => {
    const result = validateManifestStatic(validManifest());
    expect(result.stage).to.equal("static");
    expect(result.ok).to.be.true;
    expect(result.checks.every((c) => c.ok && c.executed)).to.be.true;
  });

  it("accepts the legacy flat ethereum address layout", () => {
    const manifest = validManifest();
    delete manifest.ethereum!.contracts;
    manifest.ethereum!.htlcEscrow = ESCROW;
    manifest.ethereum!.resolverRegistry = REGISTRY;
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.true;
  });
});

describe("validateManifestStatic — failure modes", () => {
  it("fails when the network field is missing", () => {
    const manifest = validManifest();
    (manifest as { network?: string }).network = "";
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "manifest.topLevel")!.issues.length
    ).to.be.greaterThan(0);
  });

  it("fails when the HTLCEscrow address is absent", () => {
    const manifest = validManifest();
    delete manifest.ethereum!.contracts!.HTLCEscrow;
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "ethereum.addresses")!.issues.join(" ")
    ).to.include("HTLCEscrow");
  });

  it("fails when an address is not address-shaped", () => {
    const manifest = validManifest();
    manifest.ethereum!.contracts!.ResolverRegistry = "not-an-address";
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "ethereum.addresses")!.issues.join(" ")
    ).to.include("ResolverRegistry");
  });

  it("fails when top-level and ethereum chainIds disagree", () => {
    const manifest = validManifest();
    manifest.ethereum!.chainId = 1;
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "manifest.chainIdConsistency")!.issues.join(" ")
    ).to.include("mismatch");
  });

  it("fails when a recorded bytecode hash is not 32-byte hex", () => {
    const manifest = validManifest();
    manifest.ethereum!.bytecodeHashes!.HTLCEscrow = "0x1234";
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "ethereum.bytecodeHashes.format")!.issues.join(" ")
    ).to.include("HTLCEscrow");
  });

  it("fails when minStake is not a decimal integer string", () => {
    const manifest = validManifest();
    manifest.config!.minStake = "0.001 ETH";
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "config.amounts")!.issues.join(" ")
    ).to.include("minStake");
  });

  it("fails when an incomplete soroban section is present", () => {
    const manifest = validManifest();
    manifest.soroban = { htlc: "CC_HTLC_ID", resolverRegistry: "" };
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "soroban.section")!.issues.join(" ")
    ).to.include("resolverRegistry");
  });

  it("warns (does not fail) when the config section is absent", () => {
    const manifest = validManifest();
    delete manifest.config;
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.true;
    expect(result.warnings.some((w) => w.includes("config"))).to.be.true;
  });

  it("validates stellar Strkey contract addresses when the section is present", () => {
    const manifest = validManifest();
    const badStrkey = "not-a-strkey";
    manifest.stellar = { contracts: { HTLC: badStrkey, ResolverRegistry: "C".repeat(56) } };
    const result = validateManifestStatic(manifest);
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "stellar.section")!.issues.join(" ")
    ).to.include("HTLC");
  });
});

// ─── LIVE stage (mocked RPC) ────────────────────────────────────────────────

describe("validateDeploymentLive — healthy mocked chain", () => {
  it("passes when every on-chain read agrees with the manifest", async () => {
    const result = await validateDeploymentLive(validManifest(), mockReader(), fakeKeccak);
    expect(result.stage).to.equal("live");
    expect(result.ok).to.be.true;
    expect(result.checks.every((c) => c.ok && c.executed)).to.be.true;
  });

  it("passes with presence-only bytecode verification when no hash is recorded", async () => {
    const manifest = validManifest();
    delete manifest.ethereum!.bytecodeHashes;
    const result = await validateDeploymentLive(manifest, mockReader(), fakeKeccak);
    expect(result.ok).to.be.true;
    expect(result.warnings.some((w) => w.includes("bytecode hash"))).to.be.true;
  });

  it("passes without an owner check when no owner is recorded (with a warning)", async () => {
    const manifest = validManifest();
    delete manifest.ethereum!.registryOwner;
    const result = await validateDeploymentLive(manifest, mockReader(), fakeKeccak);
    expect(result.ok).to.be.true;
    expect(result.warnings.some((w) => w.includes("registryOwner"))).to.be.true;
  });
});

describe("validateDeploymentLive — failure modes", () => {
  it("fails when the RPC reports a different chainId", async () => {
    const result = await validateDeploymentLive(
      validManifest(),
      mockReader({ chainId: async () => 1 }),
      fakeKeccak
    );
    expect(result.ok).to.be.false;
    const chainCheck = result.checks.find((c) => c.name === "live.chainId")!;
    expect(chainCheck.executed).to.be.true;
    expect(chainCheck.issues.join(" ")).to.include("chainId");
  });

  it("fails when no bytecode is deployed at the escrow address", async () => {
    const result = await validateDeploymentLive(
      validManifest(),
      mockReader({ getCode: async (_a: string) => "0x" }),
      fakeKeccak
    );
    expect(result.ok).to.be.false;
    const escrowCheck = result.checks.find((c) => c.name === "live.HTLCEscrow.bytecode")!;
    expect(escrowCheck.executed).to.be.true;
    expect(escrowCheck.issues.join(" ")).to.include("no bytecode");
  });

  it("fails when the on-chain runtime hash disagrees with the recorded hash", async () => {
    const result = await validateDeploymentLive(
      validManifest(),
      // getCode returns different bytecode than the manifest hash recorded,
      // and the fake keccak is length-sensitive, so vary the code length.
      mockReader({ getCode: async (_a: string) => "0x6001" }),
      fakeKeccak
    );
    expect(result.ok).to.be.false;
    const escrowCheck = result.checks.find((c) => c.name === "live.HTLCEscrow.bytecode")!;
    expect(escrowCheck.executed).to.be.true;
    expect(escrowCheck.issues.join(" ")).to.include("hash mismatch");
  });

  it("fails when the escrow points at a different registry than recorded", async () => {
    const result = await validateDeploymentLive(
      validManifest(),
      mockReader({ escrowResolverRegistry: async (_a: string) => "0x" + "9".repeat(40) }),
      fakeKeccak
    );
    expect(result.ok).to.be.false;
    const linkage = result.checks.find((c) => c.name === "live.escrowRegistryLinkage")!;
    expect(linkage.executed).to.be.true;
    expect(linkage.issues.join(" ")).to.include("resolverRegistry");
  });

  it("flags an incomplete migration when the escrow still points at the previous registry", async () => {
    const manifest = validManifest();
    manifest.ethereum!.previousResolverRegistry = "0x" + "7".repeat(40);
    const result = await validateDeploymentLive(
      manifest,
      mockReader({ escrowResolverRegistry: async (_a: string) => "0x" + "7".repeat(40) }),
      fakeKeccak
    );
    expect(result.ok).to.be.false;
    expect(
      result.checks.find((c) => c.name === "live.escrowRegistryLinkage")!.issues.join(" ")
    ).to.include("migration");
  });

  it("fails when the on-chain registry owner differs from the recorded owner", async () => {
    const result = await validateDeploymentLive(
      validManifest(),
      mockReader({ registryOwner: async (_a: string) => "0x" + "8".repeat(40) }),
      fakeKeccak
    );
    expect(result.ok).to.be.false;
    const ownerCheck = result.checks.find((c) => c.name === "live.registryOwner")!;
    expect(ownerCheck.executed).to.be.true;
    expect(ownerCheck.issues.join(" ")).to.include("owner");
  });

  it("marks a check NOT RUN when the manifest lacks the data it needs", async () => {
    const manifest = validManifest();
    delete manifest.ethereum!.contracts!.HTLCEscrow;
    delete manifest.ethereum!.htlcEscrow;
    const result = await validateDeploymentLive(manifest, mockReader(), fakeKeccak);
    expect(result.ok).to.be.false;
    const escrowCheck = result.checks.find((c) => c.name === "live.HTLCEscrow.bytecode")!;
    expect(escrowCheck.executed).to.be.false;
  });

  it("marks a check NOT RUN when the mocked RPC throws, and the stage fails", async () => {
    const result = await validateDeploymentLive(
      validManifest(),
      mockReader({ chainId: async () => { throw new Error("connection refused"); } }),
      fakeKeccak
    );
    expect(result.ok).to.be.false;
    const chainCheck = result.checks.find((c) => c.name === "live.chainId")!;
    expect(chainCheck.executed).to.be.false;
    expect(chainCheck.issues.join(" ")).to.include("connection refused");
  });
});

// ─── Reporting contract ───────────────────────────────────────────────────────

describe("formatStage — explicit mode separation in output", () => {
  it("static output states that live on-chain checks did NOT run", () => {
    const text = formatStage(validateManifestStatic(validManifest()));
    expect(text).to.include("Live on-chain checks were NOT run in static mode.");
  });

  it("static output never claims on-chain verification", () => {
    const manifest = validManifest();
    delete manifest.ethereum!.contracts!.ResolverRegistry;
    const text = formatStage(validateManifestStatic(manifest));
    expect(text).to.include("FAILED");
    expect(text).to.not.include("on-chain validation passed");
  });

  it("live output marks executed checks and not-run checks distinctly", async () => {
    const manifest = validManifest();
    delete manifest.ethereum!.bytecodeHashes;
    const result = await validateDeploymentLive(manifest, mockReader(), fakeKeccak);
    const text = formatStage(result);
    expect(text).to.include("ok");
    const notRunScenario = await validateDeploymentLive(
      validManifest(),
      mockReader({ chainId: async () => { throw new Error("down"); } }),
      fakeKeccak
    );
    expect(formatStage(notRunScenario)).to.include("NOT RUN");
  });
});
