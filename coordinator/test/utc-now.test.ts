import { describe, it, expect } from "vitest";
import { utcNowSeconds, normalizeTimestamp, utcNowSql } from "../src/persistence/utc-now.js";

describe("utcNowSeconds", () => {
  it("returns a finite integer", () => {
    const now = utcNowSeconds();
    expect(Number.isInteger(now)).toBe(true);
    expect(Number.isFinite(now)).toBe(true);
    expect(now).toBeGreaterThan(1_700_000_000); // after ~Nov 2023
    expect(now).toBeLessThan(2_000_000_000); // before ~May 2033
  });

  it("returns UTC unix seconds (no timezone offset)", () => {
    const now = utcNowSeconds();
    const dateNow = Math.floor(Date.now() / 1000);
    expect(now).toBe(dateNow);
  });
});

describe("normalizeTimestamp", () => {
  it("passes through finite numbers unchanged", () => {
    expect(normalizeTimestamp(1_700_000_000)).toBe(1_700_000_000);
  });

  it("floors non-integer numbers", () => {
    expect(normalizeTimestamp(1_700_000_000.9)).toBe(1_700_000_000);
  });

  it("converts Date to unix seconds", () => {
    const d = new Date("2023-11-15T12:00:00Z");
    expect(normalizeTimestamp(d)).toBe(1_700_046_400);
  });

  it("parses ISO-8601 strings", () => {
    expect(normalizeTimestamp("2023-11-15T12:00:00Z")).toBe(1_700_046_400);
  });

  it("defaults null/undefined to now", () => {
    const now = utcNowSeconds();
    expect(normalizeTimestamp(null)).toBeGreaterThanOrEqual(now - 1);
    expect(normalizeTimestamp(null)).toBeLessThanOrEqual(now + 1);
    expect(normalizeTimestamp(undefined)).toBeGreaterThanOrEqual(now - 1);
    expect(normalizeTimestamp(undefined)).toBeLessThanOrEqual(now + 1);
  });

  it("throws on NaN", () => {
    expect(() => normalizeTimestamp(NaN)).toThrow();
  });

  it("throws on invalid date strings", () => {
    expect(() => normalizeTimestamp("not-a-date")).toThrow();
  });

  it("throws on invalid Date objects", () => {
    expect(() => normalizeTimestamp(new Date("invalid"))).toThrow();
  });
});

describe("utcNowSql", () => {
  it("is a non-empty SQL fragment", () => {
    expect(typeof utcNowSql).toBe("string");
    expect(utcNowSql.length).toBeGreaterThan(0);
  });

  it("contains strftime for SQLite compatibility", () => {
    expect(utcNowSql).toContain("strftime('%s','now')");
  });
});
