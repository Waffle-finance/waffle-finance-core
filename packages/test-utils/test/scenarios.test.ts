import { describe, expect, it } from "vitest";
import {
  ORDER_SCENARIOS,
  destinationChain,
  lamports,
  nativeUnit,
  scenariosForDirection,
  scenariosWithPrefix,
  scenariosWithTerminalStatus,
  scenarioByName,
  sourceChain,
  stroops,
  validateScenario,
  validateScenarioCatalogue,
  wei,
} from "../src/scenarios.js";

/**
 * Structural validation of the shared scenario catalogue.
 *
 * These tests run in every consuming package via the same module, but this
 * suite is the canonical place where catalogue drift fails first. A malformed
 * fixture here would otherwise surface as confusing assertion failures in
 * coordinator, SDK, or e2e suites.
 */

describe("scenario catalogue", () => {
  it("has at least one scenario per required category", () => {
    // valid, expired, refunded, and partially observed orders — the four
    // scenario classes the E2E suites must model.
    expect(ORDER_SCENARIOS.length).toBeGreaterThanOrEqual(4);
    expect(scenariosWithTerminalStatus("claimed").length).toBeGreaterThanOrEqual(1);
    expect(scenariosWithTerminalStatus("refunded").length).toBeGreaterThanOrEqual(2);
    expect(scenariosWithPrefix("src_locked").length).toBeGreaterThanOrEqual(1);
    expect(scenariosWithPrefix("both_locked").length).toBeGreaterThanOrEqual(1);
  });

  it("is structurally valid as a whole (validation returns no problems)", () => {
    const problems = validateScenarioCatalogue();
    expect(problems).toEqual({});
  });

  it("every scenario has a unique name and hashlock", () => {
    const names = ORDER_SCENARIOS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    const hashlocks = ORDER_SCENARIOS.map((s) => s.ids.hashlock);
    expect(new Set(hashlocks).size).toBe(hashlocks.length);
  });

  it("every publicId equals wf_ + lowercase hashlock (SDK derivation parity)", () => {
    for (const scenario of ORDER_SCENARIOS) {
      expect(scenario.ids.publicId).toBe(`wf_${scenario.ids.hashlock.toLowerCase()}`);
    }
  });

  it("amounts are fully deterministic decimal strings (no floating point)", () => {
    for (const scenario of ORDER_SCENARIOS) {
      expect(scenario.srcAmount.value).toMatch(/^[0-9]+$/);
      expect(scenario.dstAmount.value).toMatch(/^[0-9]+$/);
      expect(scenario.safetyDeposit.value).toMatch(/^[0-9]+$/);
    }
  });

  it("timelock pairs keep the destination window strictly shorter than the source", () => {
    for (const scenario of ORDER_SCENARIOS) {
      expect(scenario.dstTimelockSeconds).toBeLessThan(scenario.srcTimelockSeconds);
    }
  });

  it("amount units always match the native unit of their leg's chain", () => {
    for (const scenario of ORDER_SCENARIOS) {
      expect(scenario.srcAmount.unit).toBe(nativeUnit(sourceChain(scenario.direction)));
      expect(scenario.dstAmount.unit).toBe(nativeUnit(destinationChain(scenario.direction)));
    }
  });
});

describe("scenarioByName", () => {
  it("finds a scenario by exact name", () => {
    const first = ORDER_SCENARIOS[0];
    expect(scenarioByName(first.name).name).toBe(first.name);
  });

  it("throws a message listing known scenarios for an unknown name", () => {
    expect(() => scenarioByName("does-not-exist")).toThrow(/valid-eth-to-xlm/);
  });
});

describe("lookups", () => {
  it("scenariosForDirection filters by route", () => {
    const ethToXlm = scenariosForDirection("eth_to_xlm");
    expect(ethToXlm.length).toBeGreaterThanOrEqual(1);
    for (const s of ethToXlm) expect(s.direction).toBe("eth_to_xlm");
  });

  it("scenariosWithTerminalStatus filters by terminal state", () => {
    for (const s of scenariosWithTerminalStatus("refunded")) {
      expect(s.terminalStatus).toBe("refunded");
    }
  });
});

describe("chain helpers", () => {
  it("sourceChain / destinationChain resolve every direction", () => {
    expect(sourceChain("eth_to_xlm")).toBe("ethereum");
    expect(destinationChain("eth_to_xlm")).toBe("stellar");
    expect(sourceChain("sol_to_eth")).toBe("solana");
    expect(destinationChain("sol_to_eth")).toBe("ethereum");
    expect(sourceChain("xlm_to_sol")).toBe("stellar");
    expect(destinationChain("xlm_to_sol")).toBe("solana");
  });

  it("nativeUnit maps each chain to its native unit", () => {
    expect(nativeUnit("ethereum")).toBe("wei");
    expect(nativeUnit("stellar")).toBe("stroops");
    expect(nativeUnit("solana")).toBe("lamports");
  });
});

describe("amount constructors", () => {
  it("tag amounts with their explicit unit", () => {
    expect(wei("1")).toEqual({ value: "1", unit: "wei" });
    expect(stroops("2")).toEqual({ value: "2", unit: "stroops" });
    expect(lamports("3")).toEqual({ value: "3", unit: "lamports" });
  });
});

describe("validateScenario — rejecting malformed fixtures", () => {
  const base = ORDER_SCENARIOS[0];

  const broken = (overrides: Partial<typeof base>) => ({ ...base, ...overrides });

  it("rejects an out-of-bounds timelock", () => {
    const problems = validateScenario(
      broken({ srcTimelockSeconds: 100, dstTimelockSeconds: 50 })
    );
    expect(problems.some((p) => p.includes("outside contract bounds"))).toBe(true);
  });

  it("rejects a destination timelock longer than or equal to the source timelock", () => {
    const problems = validateScenario(broken({ srcTimelockSeconds: 600, dstTimelockSeconds: 900 }));
    expect(problems.some((p) => p.includes("shorter than the source timelock"))).toBe(true);
  });

  it("rejects a claimed terminal status that the observed prefix cannot justify", () => {
    const problems = validateScenario(
      broken({ observedPrefix: "src_locked", terminalStatus: "claimed" })
    );
    expect(problems.some((p) => p.includes("cannot justify"))).toBe(true);
  });

  it("rejects a non-decimal amount value", () => {
    const problems = validateScenario(
      broken({ srcAmount: { value: "1.5e3", unit: "wei" } })
    );
    expect(problems.some((p) => p.includes("decimal integer"))).toBe(true);
  });

  it("rejects an all-zero hashlock", () => {
    const problems = validateScenario(
      broken({
        ids: { ...base.ids, hashlock: "0x" + "0".repeat(64) },
      })
    );
    expect(problems.some((p) => p.includes("all zeros"))).toBe(true);
  });

  it("rejects an amount denominated in the wrong chain unit", () => {
    const problems = validateScenario(
      broken({ srcAmount: { value: "1", unit: "stroops" } })
    );
    expect(problems.some((p) => p.includes("does not match source chain native unit"))).toBe(true);
  });
});
