/**
 * Tests for scripts/check-upgrade.ts
 *
 * Acceptance criteria:
 *   - The script declares "Mode: CHECK — read-only" in its banner before any
 *     network interaction.
 *   - `runMigrationDryRun` only reads chain state; it never sends transactions.
 *   - `compareAbis` correctly identifies removed functions as incompatible and
 *     new functions as backward-compatible additions.
 *   - The exported CHECK_MODE_BANNER constant matches what main() actually prints.
 *
 * These tests run entirely in-process against the Hardhat in-memory network,
 * which satisfies `ethers.provider.getNetwork()` without reaching any external
 * RPC. No transactions are signed or sent.
 */

import { expect } from "chai";
import { ethers } from "hardhat";
import {
  CHECK_MODE_BANNER,
  compareAbis,
  runMigrationDryRun,
} from "../scripts/check-upgrade";

// ── Mode banner ───────────────────────────────────────────────────────────────

describe("check-upgrade mode banner", () => {
  it("CHECK_MODE_BANNER contains 'Mode: CHECK'", () => {
    expect(CHECK_MODE_BANNER).to.include("Mode: CHECK");
  });

  it("CHECK_MODE_BANNER contains 'read-only'", () => {
    expect(CHECK_MODE_BANNER).to.include("read-only");
  });

  it("CHECK_MODE_BANNER contains 'no transactions'", () => {
    expect(CHECK_MODE_BANNER).to.include("no transactions");
  });
});

// ── compareAbis ───────────────────────────────────────────────────────────────

describe("compareAbis", () => {
  const base = [
    "function deposit(uint256 amount) external",
    "function withdraw(uint256 amount) external",
    "event Deposited(address indexed user, uint256 amount)",
  ];

  it("returns no issues when ABIs are identical", () => {
    expect(compareAbis(base, base)).to.deep.equal([]);
  });

  it("flags a removed function as an incompatible issue", () => {
    const current = base.filter((s) => !s.includes("withdraw"));
    const issues = compareAbis(current, base);
    expect(issues.some((i) => i.includes("withdraw") && !i.includes("backward compatible"))).to.be
      .true;
  });

  it("flags a removed event as an incompatible issue", () => {
    const current = base.filter((s) => !s.includes("Deposited"));
    const issues = compareAbis(current, base);
    expect(issues.some((i) => i.includes("Deposited") && !i.includes("backward compatible"))).to.be
      .true;
  });

  it("marks a new function addition as backward compatible", () => {
    const current = [...base, "function newFeature() external"];
    const issues = compareAbis(current, base);
    expect(issues.some((i) => i.includes("newFeature") && i.includes("backward compatible"))).to.be
      .true;
    // A backward-compatible addition must not be counted as an incompatible issue.
    const incompatible = issues.filter((i) => !i.includes("backward compatible"));
    expect(incompatible).to.have.length(0);
  });

  it("produces an empty list for empty ABIs", () => {
    expect(compareAbis([], [])).to.deep.equal([]);
  });
});

// ── runMigrationDryRun — read-only network interaction ────────────────────────

describe("runMigrationDryRun", () => {
  /**
   * Build a minimal deployment artifact fixture with the Hardhat in-memory
   * network's chain ID and two deployed contracts (a fresh HTLCEscrow +
   * ResolverRegistry). The dry-run should succeed because the chain state is
   * consistent with the fixture.
   */
  async function buildConsistentArtifact(): Promise<Record<string, unknown>> {
    const { chainId } = await ethers.provider.getNetwork();

    // Deploy a minimal stand-in ERC20 for the stake asset.
    const Token = await ethers.getContractFactory("TestERC20");
    const token = await Token.deploy("Test", "TST", 18);
    await token.waitForDeployment();
    const tokenAddr = await token.getAddress();

    // Deploy ResolverRegistry and HTLCEscrow so runMigrationDryRun can call
    // getCode() on real addresses.
    const [deployer] = await ethers.getSigners();
    const Registry = await ethers.getContractFactory("ResolverRegistry");
    const registry = await Registry.deploy(
      tokenAddr,
      BigInt("1000000000000000000"),
      deployer.address,
      deployer.address
    );
    await registry.waitForDeployment();

    const Escrow = await ethers.getContractFactory("HTLCEscrow");
    const escrow = await Escrow.deploy(await registry.getAddress(), BigInt(0));
    await escrow.waitForDeployment();

    return {
      network: "hardhat",
      chainId: Number(chainId),
      ethereum: {
        htlcEscrow: await escrow.getAddress(),
        resolverRegistry: await registry.getAddress(),
      },
    };
  }

  it("returns result objects — never undefined or throws — for a consistent artifact", async () => {
    const artifact = await buildConsistentArtifact();
    let results: Awaited<ReturnType<typeof runMigrationDryRun>> | undefined;
    // If the function throws, the test fails here (no wrapping needed).
    results = await runMigrationDryRun(artifact);
    expect(results).to.be.an("array");
    expect(results.length).to.be.greaterThan(0);
  });

  it("every result has a string 'name' and boolean 'ok' field", async () => {
    const artifact = await buildConsistentArtifact();
    const results = await runMigrationDryRun(artifact);
    for (const r of results) {
      expect(r.name).to.be.a("string");
      expect(r.ok).to.be.a("boolean");
      expect(r.issues).to.be.an("array");
    }
  });

  it("flags chain-ID mismatch when the artifact reports a wrong network", async () => {
    const artifact = await buildConsistentArtifact();
    const tampered = { ...artifact, chainId: 99999 };
    const results = await runMigrationDryRun(tampered);
    const networkResult = results.find((r) => r.name === "network");
    expect(networkResult).to.exist;
    expect(networkResult!.ok).to.be.false;
    expect(networkResult!.issues.some((i) => /chain.id mismatch/i.test(i))).to.be.true;
  });

  it("does not send any transactions (provider tx count stays at 0)", async () => {
    const artifact = await buildConsistentArtifact();
    const [deployer] = await ethers.getSigners();
    const txCountBefore = await ethers.provider.getTransactionCount(deployer.address);
    await runMigrationDryRun(artifact);
    const txCountAfter = await ethers.provider.getTransactionCount(deployer.address);
    // Deploying fixtures above sent transactions; this test checks that the
    // dry-run itself sends none — the counts must be equal after the call.
    expect(txCountAfter).to.equal(txCountBefore);
  });
});
