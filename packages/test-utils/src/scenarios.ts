/**
 * @file scenarios.ts
 *
 * Shared, typed order-scenario fixtures for E2E and integration tests.
 *
 * The e2e simulators, coordinator state-machine tests, and SDK tests model
 * overlapping order scenarios with independently handwritten amounts,
 * timelocks, and addresses.  Those copies drift.  This module defines ONE
 * typed scenario format consumed by all test packages, with explicit chain
 * units and deterministic identifiers.
 *
 * ## Design constraints (do not break)
 *
 * 1. **Deterministic.** No fixture may depend on wall-clock time, random
 *    generation, or external RPC. Every value is literal.
 * 2. **Test-only.** Production code must never import this module; it lives
 *    in `@wafflefinance/test-utils`, a package with no production consumers.
 *    Amounts are small, unrealistic numbers on purpose — nothing here is a
 *    plausible production default.
 * 3. **Explicit units.** Amounts carry the chain unit they are denominated
 *    in (`wei` / `stroops` / `lamports`); conversions between units are the
 *    consumer's job and must be an explicit call, never an implicit default.
 * 4. **Terminal states are declared, not inferred.** Each scenario names its
 *    expected final order status so coordinator and SDK tests assert the
 *    same terminal state for the same scenario.
 */

import { createHash } from "node:crypto";

// ── Units ─────────────────────────────────────────────────────────────────────

/** Native-asset unit names used by the three supported chains. */
export type ChainUnit = "wei" | "stroops" | "lamports";

/** Declare an amount in an explicit chain unit. */
export interface Amount {
  /** Raw integer amount in the named unit — always a decimal string. */
  readonly value: string;
  readonly unit: ChainUnit;
}

export const wei = (value: string): Amount => ({ value, unit: "wei" });
export const stroops = (value: string): Amount => ({ value, unit: "stroops" });
export const lamports = (value: string): Amount => ({ value, unit: "lamports" });

// ── Chain identities ──────────────────────────────────────────────────────────

export type Chain = "ethereum" | "stellar" | "solana";

export type Direction =
  | "eth_to_xlm"
  | "xlm_to_eth"
  | "eth_to_sol"
  | "sol_to_eth"
  | "xlm_to_sol"
  | "sol_to_xlm";

/** Source chain for a direction, mirroring the coordinator's semantics. */
export function sourceChain(direction: Direction): Chain {
  if (direction.startsWith("eth_")) return "ethereum";
  if (direction.startsWith("xlm_")) return "stellar";
  return "solana";
}

/** Destination chain for a direction. */
export function destinationChain(direction: Direction): Chain {
  if (direction.endsWith("_eth")) return "ethereum";
  if (direction.endsWith("_xlm")) return "stellar";
  return "solana";
}

/** Native unit of a chain. */
export function nativeUnit(chain: Chain): ChainUnit {
  if (chain === "ethereum") return "wei";
  if (chain === "stellar") return "stroops";
  return "lamports";
}

// ── Deterministic identifiers ─────────────────────────────────────────────────

/**
 * Deterministic, scenario-scoped identifiers.
 *
 * The preimage is the literal root value; the hashlock is derived from it as
 * sha256(preimage) (a pure function — same output on every run and machine),
 * and the publicId is derived from the hashlock as `wf_` + lowercase hex.
 * Tests can therefore assert the full preimage → hashlock → publicId chain
 * against the SDK's implementations without any coordination.
 */
export interface ScenarioIdentifiers {
  /** Deterministic 32-byte preimage (0x + 64 hex). NEVER a real order secret. */
  readonly preimage: `0x${string}`;
  /** Hashlock commitment: sha256(preimage) as 0x + 64 lowercase hex. */
  readonly hashlock: `0x${string}`;
  /** Public order id derived from the hashlock (wf_ + lowercase hashlock). */
  readonly publicId: string;
  /** On-chain order id reported by the source leg. */
  readonly srcChainOrderId: string;
  /** On-chain order id reported by the destination leg. */
  readonly dstChainOrderId: string;
  /** Source-leg transaction hash / signature. */
  readonly srcTxHash: string;
  /** Destination-leg transaction hash / signature. */
  readonly dstTxHash: string;
  /** Source address (chain-specific format). */
  readonly srcAddress: string;
  /** Destination address (chain-specific format). */
  readonly dstAddress: string;
}

// ── Scenario format ───────────────────────────────────────────────────────────

/** Terminal states a scenario can declare. */
export type ExpectedTerminalStatus =
  | "claimed"
  | "refunded"
  | "failed"
  | "cancelled"
  | "abandoned";

/** How far through the lifecycle the scenario drives the order. */
export type ObservedPrefix =
  | "none"          // announced only
  | "src_locked"    // source lock observed, nothing else
  | "both_locked"   // both legs locked, no secret
  | "secret_revealed"; // secret observed, settlement incomplete

/**
 * A typed order scenario shared across test packages.
 *
 * `observedPrefix` describes partial-observation scenarios (reorg gaps,
 * relayer crashes): tests using it must NOT assert terminal settlement.
 */
export interface OrderScenario {
  /** Stable scenario name — printed in failures for identification. */
  readonly name: string;
  readonly direction: Direction;
  /** Deterministic identifiers for this scenario. */
  readonly ids: ScenarioIdentifiers;
  /** Source-leg swap amount. */
  readonly srcAmount: Amount;
  /** Destination-leg swap amount. */
  readonly dstAmount: Amount;
  /** Safety deposit required on order creation. */
  readonly safetyDeposit: Amount;
  /** Source-leg timelock, in seconds. */
  readonly srcTimelockSeconds: number;
  /** Destination-leg timelock, in seconds. */
  readonly dstTimelockSeconds: number;
  /** How far the lifecycle is observed before the scenario ends. */
  readonly observedPrefix: ObservedPrefix;
  /** Terminal status the scenario must end in. */
  readonly terminalStatus: ExpectedTerminalStatus;
  /** Free-form notes documenting test-specific assumptions. */
  readonly notes?: string;
}

// ── Canonical constants ───────────────────────────────────────────────────────

/**
 * Bounds mirrored from HTLCEscrow.sol and the Soroban HTLC contract.
 * Consumers validate against these rather than redefining bounds locally.
 */
export const MIN_TIMELOCK_SECONDS = 300;
export const MAX_TIMELOCK_SECONDS = 24 * 60 * 60;

/** Canonical asymmetric route: 24 h source, 12 h destination. */
export const CANONICAL_SRC_TIMELOCK_SECONDS = 24 * 60 * 60;
export const CANONICAL_DST_TIMELOCK_SECONDS = 12 * 60 * 60;

// Deterministic identifier literals — one distinct pattern per scenario.
//
// Each scenario carries a literal preimage; its hashlock is derived as
// sha256(preimage) at module load (pure, deterministic) so tests never need
// to hardcode digests that could drift from the preimage.
function sha256OfPreimage(preimage: `0x${string}`): `0x${string}` {
  const digest = createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex");
  return `0x${digest}`;
}

const ID_PREIMAGE_A = `0x${"01".repeat(32)}` as const;
const ID_PREIMAGE_B = `0x${"02".repeat(32)}` as const;
const ID_PREIMAGE_C = `0x${"03".repeat(32)}` as const;
const ID_PREIMAGE_D = `0x${"04".repeat(32)}` as const;

const ID_HASHLOCK_A = sha256OfPreimage(ID_PREIMAGE_A);
const ID_HASHLOCK_B = sha256OfPreimage(ID_PREIMAGE_B);
const ID_HASHLOCK_C = sha256OfPreimage(ID_PREIMAGE_C);
const ID_HASHLOCK_D = sha256OfPreimage(ID_PREIMAGE_D);

/**
 * Derive the canonical public order id exactly as the SDK's
 * `orderIdFromHashlock` does: `wf_` + lowercase hashlock. Mirroring the
 * derivation here keeps test-utils independent of the SDK, while a shared
 * unit test asserts parity with the real implementation so drift fails loudly.
 */
function publicIdFromHashlock(hashlock: string): string {
  return `wf_${hashlock.toLowerCase()}`;
}

// ── Scenario catalogue ────────────────────────────────────────────────────────

/**
 * The shared scenario catalogue.
 *
 * Every scenario is fully deterministic: identifier roots are literal, and
 * derived identifiers (hashlock, publicId) are computed with pure functions
 * at module load — importing this module performs no I/O and produces the
 * same values in every package and on every run.
 */
export const ORDER_SCENARIOS: readonly OrderScenario[] = [
  {
    name: "valid-eth-to-xlm",
    direction: "eth_to_xlm",
    ids: {
      preimage: ID_PREIMAGE_A,
      hashlock: ID_HASHLOCK_A,
      publicId: publicIdFromHashlock(ID_HASHLOCK_A),
      srcChainOrderId: "4711",
      dstChainOrderId: "4712",
      srcTxHash: `0x${"aa".repeat(32)}`,
      dstTxHash: `0x${"bb".repeat(32)}`,
      srcAddress: "0x" + "11".repeat(20),
      dstAddress: "G" + "A".repeat(55),
    },
    srcAmount: wei("1000000000000000"),   // 0.001 ETH
    dstAmount: stroops("990000000"),      // 99 XLM
    safetyDeposit: wei("1000000000000000"),
    srcTimelockSeconds: CANONICAL_SRC_TIMELOCK_SECONDS,
    dstTimelockSeconds: CANONICAL_DST_TIMELOCK_SECONDS,
    observedPrefix: "secret_revealed",
    terminalStatus: "claimed",
    notes: "Happy path: user locks ETH, resolver locks XLM, preimage reveals, both legs claimed.",
  },
  {
    name: "expired-sol-to-eth",
    direction: "sol_to_eth",
    ids: {
      preimage: ID_PREIMAGE_B,
      hashlock: ID_HASHLOCK_B,
      publicId: publicIdFromHashlock(ID_HASHLOCK_B),
      srcChainOrderId: "5211",
      dstChainOrderId: "5212",
      srcTxHash: `0x${"cc".repeat(32)}`,
      dstTxHash: `0x${"dd".repeat(32)}`,
      srcAddress: "So" + "l".repeat(30),
      dstAddress: "0x" + "22".repeat(20),
    },
    srcAmount: lamports("1000000"),
    dstAmount: wei("990000000000000"),
    safetyDeposit: wei("1000000000000000"),
    srcTimelockSeconds: CANONICAL_SRC_TIMELOCK_SECONDS,
    dstTimelockSeconds: CANONICAL_DST_TIMELOCK_SECONDS,
    observedPrefix: "both_locked",
    terminalStatus: "refunded",
    notes:
      "Neither party claims; destination timelock expires first (resolver refunds ETH), " +
      "then source expires (user refunds SOL). Terminal state refunded on both legs.",
  },
  {
    name: "refunded-xlm-to-eth",
    direction: "xlm_to_eth",
    ids: {
      preimage: ID_PREIMAGE_C,
      hashlock: ID_HASHLOCK_C,
      publicId: publicIdFromHashlock(ID_HASHLOCK_C),
      srcChainOrderId: "6311",
      dstChainOrderId: "6312",
      srcTxHash: `0x${"ee".repeat(32)}`,
      dstTxHash: `0x${"ff".repeat(32)}`,
      srcAddress: "G" + "B".repeat(55),
      dstAddress: "0x" + "33".repeat(20),
    },
    srcAmount: stroops("500000000"),
    dstAmount: wei("500000000000000"),
    safetyDeposit: wei("1000000000000000"),
    srcTimelockSeconds: 600,
    dstTimelockSeconds: 300,
    observedPrefix: "src_locked",
    terminalStatus: "refunded",
    notes:
      "Resolver never creates the destination lock; only the source leg exists. " +
      "Source-only stuck order refunded after expiry (backstop path).",
  },
  {
    name: "partially-observed-eth-to-sol",
    direction: "eth_to_sol",
    ids: {
      preimage: ID_PREIMAGE_D,
      hashlock: ID_HASHLOCK_D,
      publicId: publicIdFromHashlock(ID_HASHLOCK_D),
      srcChainOrderId: "7411",
      dstChainOrderId: "7412",
      srcTxHash: `0x${"ab".repeat(32)}`,
      dstTxHash: `0x${"cd".repeat(32)}`,
      srcAddress: "0x" + "44".repeat(20),
      dstAddress: "So" + "s".repeat(30),
    },
    srcAmount: wei("2000000000000000"),
    dstAmount: lamports("2000000"),
    safetyDeposit: wei("1000000000000000"),
    srcTimelockSeconds: CANONICAL_SRC_TIMELOCK_SECONDS / 2,
    dstTimelockSeconds: CANONICAL_DST_TIMELOCK_SECONDS / 2,
    observedPrefix: "both_locked",
    terminalStatus: "claimed",
    notes:
      "Both legs locked, secret observed late in the window — settlement succeeds, " +
      "but reconcilers must tolerate partial observations before completion. " +
      "Tests MUST NOT assert terminal settlement until the driver delivers the secret.",
  },
] as const;

// ── Lookups and validation ─────────────────────────────────────────────────────

/** Find a scenario by exact name; throws when absent (fail loudly). */
export function scenarioByName(name: string): OrderScenario {
  const found = ORDER_SCENARIOS.find((s) => s.name === name);
  if (!found) {
    throw new Error(
      `Unknown scenario "${name}". Known scenarios: ${ORDER_SCENARIOS.map((s) => s.name).join(", ")}`
    );
  }
  return found;
}

/** All scenarios whose declared terminal status matches. */
export function scenariosWithTerminalStatus(status: ExpectedTerminalStatus): OrderScenario[] {
  return ORDER_SCENARIOS.filter((s) => s.terminalStatus === status);
}

/** All scenarios ending at a given observed prefix. */
export function scenariosWithPrefix(prefix: ObservedPrefix): OrderScenario[] {
  return ORDER_SCENARIOS.filter((s) => s.observedPrefix === prefix);
}

/** All scenarios for a given route direction. */
export function scenariosForDirection(direction: Direction): OrderScenario[] {
  return ORDER_SCENARIOS.filter((s) => s.direction === direction);
}

// ── Structural validation ─────────────────────────────────────────────────────

/**
 * Validate a scenario's internal consistency.
 *
 * Used by a shared unit test so malformed fixture entries fail at test time
 * in every package that consumes them, rather than producing silent drift.
 * Returns a list of problems; empty means valid.
 */
export function validateScenario(scenario: OrderScenario): string[] {
  const problems: string[] = [];

  if (!/^[0-9a-z-]+$/.test(scenario.name)) {
    problems.push(`name "${scenario.name}" must be kebab-case`);
  }

  const hex32 = /^0x[0-9a-f]{64}$/;
  if (!hex32.test(scenario.ids.preimage)) {
    problems.push("preimage must be 0x + 64 lowercase hex chars");
  }
  if (!hex32.test(scenario.ids.hashlock)) {
    problems.push("hashlock must be 0x + 64 lowercase hex chars");
  }
  if (/^0x0+$/.test(scenario.ids.hashlock)) {
    problems.push("hashlock must not be all zeros");
  }
  // Derivation chain: hashlock === sha256(preimage) and publicId === wf_ + hashlock.
  const expectedHashlock = sha256OfPreimage(scenario.ids.preimage);
  if (hex32.test(scenario.ids.preimage) && scenario.ids.hashlock !== expectedHashlock) {
    problems.push(
      `hashlock is not sha256(preimage): expected ${expectedHashlock}, got ${scenario.ids.hashlock}`
    );
  }
  if (scenario.ids.publicId !== `wf_${scenario.ids.hashlock.toLowerCase()}`) {
    problems.push(
      `publicId "${scenario.ids.publicId}" is not wf_ + lowercase hashlock (${scenario.ids.hashlock})`
    );
  }

  for (const [label, amount] of [
    ["srcAmount", scenario.srcAmount],
    ["dstAmount", scenario.dstAmount],
    ["safetyDeposit", scenario.safetyDeposit],
  ] as const) {
    if (!/^[0-9]+$/.test(amount.value)) {
      problems.push(`${label}.value "${amount.value}" must be a non-negative decimal integer string`);
    }
  }

  for (const [label, seconds] of [
    ["srcTimelockSeconds", scenario.srcTimelockSeconds],
    ["dstTimelockSeconds", scenario.dstTimelockSeconds],
  ] as const) {
    if (!Number.isSafeInteger(seconds)) {
      problems.push(`${label} must be a safe integer`);
    } else if (seconds < MIN_TIMELOCK_SECONDS || seconds > MAX_TIMELOCK_SECONDS) {
      problems.push(
        `${label}=${seconds}s outside contract bounds [${MIN_TIMELOCK_SECONDS}, ${MAX_TIMELOCK_SECONDS}]`
      );
    }
  }

  // Refund-window ordering: the destination refund boundary must close before
  // the source refund boundary opens (the protocol's timelock invariant).
  if (scenario.dstTimelockSeconds >= scenario.srcTimelockSeconds) {
    problems.push(
      `destination timelock (${scenario.dstTimelockSeconds}s) must be shorter than the ` +
        `source timelock (${scenario.srcTimelockSeconds}s) so the resolver's refund window ` +
        "closes before the user's opens"
    );
  }

  // A partially observed scenario must not claim a terminal settlement that
  // its prefix cannot justify. Claiming requires both legs to exist, so the
  // prefix must be at least "both_locked"; refund/failure paths are open at
  // any observation depth.
  const prefixSupportsTerminal =
    scenario.terminalStatus === "claimed"
      ? scenario.observedPrefix === "both_locked" || scenario.observedPrefix === "secret_revealed"
      : true;
  if (!prefixSupportsTerminal) {
    problems.push(
      `observedPrefix "${scenario.observedPrefix}" cannot justify terminalStatus "${scenario.terminalStatus}"`
    );
  }

  // Unit sanity: amounts must be denominated in the native unit of the leg's chain.
  const srcChain = sourceChain(scenario.direction);
  const dstChain = destinationChain(scenario.direction);
  if (scenario.srcAmount.unit !== nativeUnit(srcChain)) {
    problems.push(
      `srcAmount unit "${scenario.srcAmount.unit}" does not match source chain native unit "${nativeUnit(srcChain)}"`
    );
  }
  if (scenario.dstAmount.unit !== nativeUnit(dstChain)) {
    problems.push(
      `dstAmount unit "${scenario.dstAmount.unit}" does not match destination chain native unit "${nativeUnit(dstChain)}"`
    );
  }

  return problems;
}

/** Validate every scenario in the catalogue; returns problems keyed by name. */
export function validateScenarioCatalogue(): Record<string, string[]> {
  const problems: Record<string, string[]> = {};
  const names = new Set<string>();
  const hashlocks = new Set<string>();
  const preimages = new Set<string>();

  for (const scenario of ORDER_SCENARIOS) {
    const issues = validateScenario(scenario);
    if (issues.length > 0) problems[scenario.name] = issues;

    if (names.has(scenario.name)) {
      problems[scenario.name] = [...(problems[scenario.name] ?? []), "duplicate scenario name"];
    }
    names.add(scenario.name);

    if (hashlocks.has(scenario.ids.hashlock)) {
      problems[scenario.name] = [
        ...(problems[scenario.name] ?? []),
        "duplicate hashlock across scenarios",
      ];
    }
    hashlocks.add(scenario.ids.hashlock);

    if (preimages.has(scenario.ids.preimage)) {
      problems[scenario.name] = [
        ...(problems[scenario.name] ?? []),
        "duplicate preimage across scenarios",
      ];
    }
    preimages.add(scenario.ids.preimage);
  }

  return problems;
}
