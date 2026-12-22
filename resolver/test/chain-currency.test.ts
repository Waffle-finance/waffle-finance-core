/**
 * @file chain-currency.test.ts
 *
 * Tests for the chain-native currency metadata and unit-safe amount parsing.
 *
 * Covers:
 *  - Each supported chain's currency descriptor (decimals, symbol, baseUnit)
 *  - Integer-string parsing for all three chains
 *  - Decimal-string parsing with exact precision
 *  - Rejection of values with too many decimal places
 *  - Rejection of negative, empty, scientific-notation, and malformed strings
 *  - Cross-chain comparison guard (CrossChainComparisonError)
 *  - isAtLeast / isBelow within the same chain
 *  - formatChainAmount output format
 *  - stakeWithCurrency integration helper
 */

import { describe, it, expect } from "vitest";
import {
  ETH,
  XLM,
  SOL,
  CHAIN_CURRENCY,
  parseChainNativeAmount,
  InvalidChainAmountError,
  CrossChainComparisonError,
  isAtLeast,
  isBelow,
  formatChainAmount,
  stakeWithCurrency,
  type ChainNativeAmount,
} from "../src/chain-currency.js";

// ── Currency descriptor constants ─────────────────────────────────────────────

describe("chain currency descriptors", () => {
  it("ETH has 18 decimals and base unit wei", () => {
    expect(ETH.chain).toBe("ethereum");
    expect(ETH.symbol).toBe("ETH");
    expect(ETH.decimals).toBe(18);
    expect(ETH.baseUnit).toBe("wei");
  });

  it("XLM has 7 decimals and base unit stroop", () => {
    expect(XLM.chain).toBe("soroban");
    expect(XLM.symbol).toBe("XLM");
    expect(XLM.decimals).toBe(7);
    expect(XLM.baseUnit).toBe("stroop");
  });

  it("SOL has 9 decimals and base unit lamport", () => {
    expect(SOL.chain).toBe("solana");
    expect(SOL.symbol).toBe("SOL");
    expect(SOL.decimals).toBe(9);
    expect(SOL.baseUnit).toBe("lamport");
  });

  it("CHAIN_CURRENCY maps every supported chain to the correct descriptor", () => {
    expect(CHAIN_CURRENCY.ethereum).toBe(ETH);
    expect(CHAIN_CURRENCY.soroban).toBe(XLM);
    expect(CHAIN_CURRENCY.solana).toBe(SOL);
  });
});

// ── parseChainNativeAmount — integer strings ──────────────────────────────────

describe("parseChainNativeAmount — integer input (already in base units)", () => {
  it("parses ETH: 1 ETH as 1e18 wei", () => {
    const result = parseChainNativeAmount("1000000000000000000", "minBalance", ETH);
    expect(result.raw).toBe(1_000_000_000_000_000_000n);
    expect(result.currency).toBe(ETH);
  });

  it("parses XLM: 1 XLM as 1e7 stroops", () => {
    const result = parseChainNativeAmount("10000000", "minBalance", XLM);
    expect(result.raw).toBe(10_000_000n);
    expect(result.currency).toBe(XLM);
  });

  it("parses SOL: 1 SOL as 1e9 lamports", () => {
    const result = parseChainNativeAmount("1000000000", "minBalance", SOL);
    expect(result.raw).toBe(1_000_000_000n);
    expect(result.currency).toBe(SOL);
  });

  it("parses zero for any chain", () => {
    expect(parseChainNativeAmount("0", "fee", ETH).raw).toBe(0n);
    expect(parseChainNativeAmount("0", "fee", XLM).raw).toBe(0n);
    expect(parseChainNativeAmount("0", "fee", SOL).raw).toBe(0n);
  });

  it("parses a large ETH amount exceeding MAX_SAFE_INTEGER", () => {
    // 10 ETH = 10e18 wei — well beyond Number.MAX_SAFE_INTEGER
    const result = parseChainNativeAmount("10000000000000000000", "threshold", ETH);
    expect(result.raw).toBe(10_000_000_000_000_000_000n);
  });
});

// ── parseChainNativeAmount — decimal strings ──────────────────────────────────

describe("parseChainNativeAmount — decimal input (whole-unit value)", () => {
  it("parses 0.5 ETH → 500000000000000000 wei", () => {
    const result = parseChainNativeAmount("0.5", "minBalance", ETH);
    expect(result.raw).toBe(500_000_000_000_000_000n);
  });

  it("parses 0.5 XLM → 5000000 stroops", () => {
    const result = parseChainNativeAmount("0.5", "minBalance", XLM);
    expect(result.raw).toBe(5_000_000n);
  });

  it("parses 0.5 SOL → 500000000 lamports", () => {
    const result = parseChainNativeAmount("0.5", "minBalance", SOL);
    expect(result.raw).toBe(500_000_000n);
  });

  it("parses 1.0000001 XLM → 10000001 stroops (maximum XLM precision)", () => {
    const result = parseChainNativeAmount("1.0000001", "minBalance", XLM);
    expect(result.raw).toBe(10_000_001n);
  });

  it("parses 0.000000001 SOL → 1 lamport (maximum SOL precision)", () => {
    const result = parseChainNativeAmount("0.000000001", "minBalance", SOL);
    expect(result.raw).toBe(1n);
  });

  it("parses 0.000000000000000001 ETH → 1 wei (maximum ETH precision)", () => {
    const result = parseChainNativeAmount("0.000000000000000001", "minBalance", ETH);
    expect(result.raw).toBe(1n);
  });

  it("pads a short fractional part correctly (0.1 ETH → 1e17 wei)", () => {
    const result = parseChainNativeAmount("0.1", "fee", ETH);
    expect(result.raw).toBe(100_000_000_000_000_000n);
  });
});

// ── parseChainNativeAmount — precision rejection ──────────────────────────────

describe("parseChainNativeAmount — rejects unsupported precision", () => {
  it("rejects 0.000000001 XLM (9 decimal places, XLM only has 7)", () => {
    expect(() => parseChainNativeAmount("0.000000001", "minBalance", XLM))
      .toThrow(InvalidChainAmountError);
    expect(() => parseChainNativeAmount("0.000000001", "minBalance", XLM))
      .toThrow(/7/); // mentions the supported decimal count
  });

  it("rejects 0.0000000001 SOL (10 decimal places, SOL only has 9)", () => {
    expect(() => parseChainNativeAmount("0.0000000001", "fee", SOL))
      .toThrow(InvalidChainAmountError);
    expect(() => parseChainNativeAmount("0.0000000001", "fee", SOL))
      .toThrow(/9/);
  });

  it("rejects 0.0000000000000000001 ETH (19 decimal places, ETH only has 18)", () => {
    expect(() => parseChainNativeAmount("0.0000000000000000001", "threshold", ETH))
      .toThrow(InvalidChainAmountError);
    expect(() => parseChainNativeAmount("0.0000000000000000001", "threshold", ETH))
      .toThrow(/18/);
  });

  it("error message names the offending field", () => {
    try {
      parseChainNativeAmount("0.000000001", "myFeeSetting", XLM);
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidChainAmountError);
      expect((err as InvalidChainAmountError).message).toContain("myFeeSetting");
      expect((err as InvalidChainAmountError).field).toBe("myFeeSetting");
      expect((err as InvalidChainAmountError).currency).toBe(XLM);
    }
  });
});

// ── parseChainNativeAmount — invalid inputs ───────────────────────────────────

describe("parseChainNativeAmount — rejects malformed inputs", () => {
  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["negative integer", "-1"],
    ["negative decimal", "-0.5"],
    ["scientific notation", "1e18"],
    ["scientific notation uppercase", "1E18"],
    ["two decimal points", "1.2.3"],
    ["non-numeric string", "one"],
    ["hex string", "0x1a"],
    ["trailing dot", "100."],
  ])("rejects '%s' (%s)", (_label, value) => {
    expect(() => parseChainNativeAmount(value, "field", ETH))
      .toThrow(InvalidChainAmountError);
  });
});

// ── Cross-chain comparison guard ──────────────────────────────────────────────

describe("cross-chain comparison guard", () => {
  const oneEth: ChainNativeAmount = { raw: 1_000_000_000_000_000_000n, currency: ETH };
  const oneXlm: ChainNativeAmount = { raw: 10_000_000n, currency: XLM };
  const oneSol: ChainNativeAmount = { raw: 1_000_000_000n, currency: SOL };

  it("isAtLeast throws CrossChainComparisonError for ETH vs XLM", () => {
    expect(() => isAtLeast(oneEth, oneXlm)).toThrow(CrossChainComparisonError);
  });

  it("isAtLeast throws CrossChainComparisonError for XLM vs SOL", () => {
    expect(() => isAtLeast(oneXlm, oneSol)).toThrow(CrossChainComparisonError);
  });

  it("isBelow throws CrossChainComparisonError for SOL vs ETH", () => {
    expect(() => isBelow(oneSol, oneEth)).toThrow(CrossChainComparisonError);
  });

  it("error message names both chains", () => {
    try {
      isAtLeast(oneEth, oneXlm);
    } catch (err) {
      expect(err).toBeInstanceOf(CrossChainComparisonError);
      const msg = (err as CrossChainComparisonError).message;
      expect(msg).toContain("ETH");
      expect(msg).toContain("XLM");
      expect(msg).toContain("ethereum");
      expect(msg).toContain("soroban");
    }
  });
});

// ── isAtLeast / isBelow — same-chain ─────────────────────────────────────────

describe("isAtLeast / isBelow — same-chain comparisons", () => {
  const tenEth: ChainNativeAmount = { raw: 10_000_000_000_000_000_000n, currency: ETH };
  const halfEth: ChainNativeAmount = { raw: 500_000_000_000_000_000n, currency: ETH };
  const zeroEth: ChainNativeAmount = { raw: 0n, currency: ETH };

  it("10 ETH >= 0.5 ETH", () => {
    expect(isAtLeast(tenEth, halfEth)).toBe(true);
  });

  it("0.5 ETH < 10 ETH", () => {
    expect(isBelow(halfEth, tenEth)).toBe(true);
  });

  it("equal amounts: isAtLeast is true, isBelow is false", () => {
    expect(isAtLeast(halfEth, halfEth)).toBe(true);
    expect(isBelow(halfEth, halfEth)).toBe(false);
  });

  it("zero is below any positive amount", () => {
    expect(isBelow(zeroEth, halfEth)).toBe(true);
    expect(isAtLeast(zeroEth, halfEth)).toBe(false);
  });

  it("XLM comparison: 10 XLM >= 1 XLM", () => {
    const tenXlm: ChainNativeAmount = { raw: 100_000_000n, currency: XLM };
    const oneXlm: ChainNativeAmount = { raw: 10_000_000n, currency: XLM };
    expect(isAtLeast(tenXlm, oneXlm)).toBe(true);
    expect(isBelow(oneXlm, tenXlm)).toBe(true);
  });

  it("SOL comparison: 0.1 SOL < 1 SOL", () => {
    const pointOneSol: ChainNativeAmount = { raw: 100_000_000n, currency: SOL };
    const oneSol: ChainNativeAmount = { raw: 1_000_000_000n, currency: SOL };
    expect(isBelow(pointOneSol, oneSol)).toBe(true);
    expect(isAtLeast(oneSol, pointOneSol)).toBe(true);
  });
});

// ── formatChainAmount ─────────────────────────────────────────────────────────

describe("formatChainAmount", () => {
  it("formats 0.5 ETH with wei count", () => {
    const amount: ChainNativeAmount = { raw: 500_000_000_000_000_000n, currency: ETH };
    const formatted = formatChainAmount(amount);
    expect(formatted).toContain("0.5 ETH");
    expect(formatted).toContain("500000000000000000 wei");
  });

  it("formats 1 XLM as 1.0 XLM and 10000000 stroop", () => {
    const amount: ChainNativeAmount = { raw: 10_000_000n, currency: XLM };
    const formatted = formatChainAmount(amount);
    expect(formatted).toContain("XLM");
    expect(formatted).toContain("10000000 stroop");
  });

  it("formats 0 for any chain", () => {
    const zero: ChainNativeAmount = { raw: 0n, currency: SOL };
    const formatted = formatChainAmount(zero);
    expect(formatted).toContain("SOL");
    expect(formatted).toContain("0 lamport");
  });

  it("includes both decimal and base-unit representations", () => {
    const amount: ChainNativeAmount = { raw: 1n, currency: ETH };
    const formatted = formatChainAmount(amount);
    // 1 wei should appear as a decimal < 1 and the raw wei count
    expect(formatted).toMatch(/ETH/);
    expect(formatted).toMatch(/1 wei/);
  });
});

// ── stakeWithCurrency ─────────────────────────────────────────────────────────

describe("stakeWithCurrency integration helper", () => {
  it("wraps a bigint stake in the correct chain currency", () => {
    const stake = stakeWithCurrency(100_000_000_000_000_000_000n, "ethereum");
    expect(stake.currency).toBe(ETH);
    expect(stake.raw).toBe(100_000_000_000_000_000_000n);
  });

  it("wraps a Soroban stake in XLM currency", () => {
    const stake = stakeWithCurrency(500_000_000n, "soroban");
    expect(stake.currency).toBe(XLM);
    expect(stake.raw).toBe(500_000_000n);
  });

  it("allows safe comparison once wrapped", () => {
    const stake = stakeWithCurrency(100n, "ethereum");
    const minStake = stakeWithCurrency(50n, "ethereum");
    expect(isAtLeast(stake, minStake)).toBe(true);
  });

  it("prevents comparison between wrapped stakes from different chains", () => {
    const evmStake = stakeWithCurrency(100n, "ethereum");
    const sorobanMin = stakeWithCurrency(50n, "soroban");
    expect(() => isAtLeast(evmStake, sorobanMin)).toThrow(CrossChainComparisonError);
  });
});
