import { describe, expect, it } from "vitest";
import {
  ORDER_SCENARIOS,
  scenariosWithPrefix,
  sourceChain,
  destinationChain,
  type OrderScenario,
} from "@wafflefinance/test-utils/scenarios";
import {
  EvmHtlcSim,
  SimError,
  SorobanHtlcSim,
  SolanaHtlcSim,
  type HtlcSim,
} from "./sim.js";

/**
 * Scenario-catalogue-driven cross-chain tests — shared typed fixtures.
 *
 * The shared catalogue in @wafflefinance/test-utils/scenarios declares each
 * scenario's route, amounts (explicit chain units), timelocks, deterministic
 * preimage/hashlock/publicId identifiers, observed prefix, and terminal
 * status. This suite drives every scenario through the in-process chain
 * simulators — the same fixtures coordinator and SDK tests consume — so
 * identifiers, deadlines, and terminal-state expectations cannot drift between
 * test packages.
 *
 * Determinism contract: nothing here reads the wall clock, generates random
 * values, or performs RPC. Time advances relative to each simulator's
 * construction time, so assertions use deltas, never absolute times. Each
 * scenario's hashlock is sha256 of its preimage (validated by the catalogue's
 * own structural tests), so claimOrder succeeds exactly where the scenario
 * says it should.
 */

const CHAIN_SIMS: Record<"ethereum" | "stellar" | "solana", () => HtlcSim> = {
  ethereum: () => new EvmHtlcSim(),
  stellar: () => new SorobanHtlcSim(),
  solana: () => new SolanaHtlcSim(),
};

function simForChain(chain: "ethereum" | "stellar" | "solana"): HtlcSim {
  return CHAIN_SIMS[chain]();
}

describe("shared scenario catalogue drives the cross-chain simulators", () => {
  it("every scenario can be instantiated on its source chain", () => {
    for (const scenario of ORDER_SCENARIOS) {
      const sim = simForChain(sourceChain(scenario.direction));
      const id = sim.createOrder({
        hashlock: scenario.ids.hashlock,
        timelockSeconds: scenario.srcTimelockSeconds,
      });
      const order = sim.getOrder(id);
      expect(order.status).toBe("Funded");
      expect(order.hashlock).toBe(scenario.ids.hashlock);
    }
  });

  it("every scenario can be instantiated on its destination chain", () => {
    for (const scenario of ORDER_SCENARIOS) {
      const sim = simForChain(destinationChain(scenario.direction));
      const id = sim.createOrder({
        hashlock: scenario.ids.hashlock,
        timelockSeconds: scenario.dstTimelockSeconds,
      });
      const order = sim.getOrder(id);
      expect(order.status).toBe("Funded");
      expect(order.hashlock).toBe(scenario.ids.hashlock);
    }
  });

  it("valid scenarios claim on both legs with the scenario preimage", () => {
    const valid = ORDER_SCENARIOS.filter((s) => s.terminalStatus === "claimed");
    expect(valid.length).toBeGreaterThanOrEqual(1);

    for (const scenario of valid) {
      const srcSim = simForChain(sourceChain(scenario.direction));
      const dstSim = simForChain(destinationChain(scenario.direction));

      const srcId = srcSim.createOrder({
        hashlock: scenario.ids.hashlock,
        timelockSeconds: scenario.srcTimelockSeconds,
      });
      const dstId = dstSim.createOrder({
        hashlock: scenario.ids.hashlock,
        timelockSeconds: scenario.dstTimelockSeconds,
      });

      // A preimage belonging to a different scenario must be rejected first —
      // the catalogue guarantees distinct preimages across scenarios.
      const other = ORDER_SCENARIOS.find((s) => s.name !== scenario.name)!;
      expect(() => dstSim.claimOrder(dstId, other.ids.preimage)).toThrow(/InvalidPreimage/);

      // The scenario's own preimage unlocks both legs (sha256 hashlock path,
      // valid on all three chains).
      dstSim.claimOrder(dstId, scenario.ids.preimage);
      srcSim.claimOrder(srcId, scenario.ids.preimage);

      expect(dstSim.getOrder(dstId).status).toBe("Claimed");
      expect(srcSim.getOrder(srcId).status).toBe("Claimed");
    }
  });

  it("expired scenarios refund on the destination chain after its timelock", () => {
    const expired = ORDER_SCENARIOS.filter(
      (s) => s.terminalStatus === "refunded" && s.observedPrefix !== "secret_revealed"
    );
    expect(expired.length).toBeGreaterThanOrEqual(2);

    for (const scenario of expired) {
      const dstSim = simForChain(destinationChain(scenario.direction));
      const dstId = dstSim.createOrder({
        hashlock: scenario.ids.hashlock,
        timelockSeconds: scenario.dstTimelockSeconds,
      });

      // Before expiry refund is blocked.
      expect(() => dstSim.refundOrder(dstId)).toThrow(SimError);

      // Advance exactly past the destination timelock (deterministic delta).
      dstSim.advanceTime(scenario.dstTimelockSeconds + 1);
      dstSim.refundOrder(dstId);
      expect(dstSim.getOrder(dstId).status).toBe("Refunded");
    }
  });

  it("source-only scenarios stay funded until the source timelock expires, then refund", () => {
    const sourceOnly = scenariosWithPrefix("src_locked");
    expect(sourceOnly.length).toBeGreaterThanOrEqual(1);

    for (const scenario of sourceOnly) {
      const srcSim = simForChain(sourceChain(scenario.direction));
      const srcId = srcSim.createOrder({
        hashlock: scenario.ids.hashlock,
        timelockSeconds: scenario.srcTimelockSeconds,
      });

      // Destination lock is never created — nothing observes it.

      expect(() => srcSim.refundOrder(srcId)).toThrow(/NotExpired/);
      srcSim.advanceTime(scenario.srcTimelockSeconds + 1);
      srcSim.refundOrder(srcId);
      expect(srcSim.getOrder(srcId).status).toBe("Refunded");
    }
  });

  it("a refund executed on the source leg cannot be claimed afterwards", () => {
    const scenario = ORDER_SCENARIOS.find(
      (s) => s.observedPrefix === "src_locked" && s.terminalStatus === "refunded"
    ) as OrderScenario;

    const srcSim = simForChain(sourceChain(scenario.direction));
    const srcId = srcSim.createOrder({
      hashlock: scenario.ids.hashlock,
      timelockSeconds: scenario.srcTimelockSeconds,
    });

    srcSim.advanceTime(scenario.srcTimelockSeconds + 1);
    srcSim.refundOrder(srcId);

    expect(() => srcSim.claimOrder(srcId, scenario.ids.preimage)).toThrow(/OrderNotClaimable/);
  });
});
