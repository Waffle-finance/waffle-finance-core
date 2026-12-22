/**
 * @file export-allowlist.test.ts
 *
 * Regression tests for the coordinator export allowlist.
 *
 * These tests exist to catch accidental schema drift: if a new field is added
 * to OrderRow, OrderLifecycleExport, or an audit event payload, and that field
 * is a secret or internal detail, the tests here fail CI before the change ships.
 *
 * Covered scenarios:
 *  - Clean canonical export passes (no violations)
 *  - Preimage in secret.preimage must be null; non-null preimage is a violation
 *  - Direct preimage field at top level is a violation
 *  - Preimage nested inside event payload is a violation
 *  - Preimage nested inside event payload array is a violation
 *  - All DENIED_EXPORT_FIELDS are individually caught
 *  - Unrecognised fields that are not in DENIED are caught as NOT_IN_ALLOWLIST
 *  - Internal fields (preimageEncVersion, id, lastEthBlock, etc.) are caught
 *  - Deeply nested secret field (beyond the standard structure) is caught
 *  - Bulk export scan: one dirty order in many fails and reports it
 *  - assertExportPayloadClean throws ExportAllowlistViolationError with detail
 *  - Future field fixture: adding any new field to a production export fails
 */

import { describe, it, expect } from "vitest";
import {
  findExportViolations,
  assertExportPayloadClean,
  ExportAllowlistViolationError,
  DENIED_EXPORT_FIELDS,
  EXPORT_TOP_LEVEL_ALLOWLIST,
  type ExportViolation,
} from "../src/services/export-allowlist.js";
import type { OrderLifecycleExport } from "../src/services/order-export.js";

// ── Canonical clean fixture ───────────────────────────────────────────────────

function cleanExport(overrides: Record<string, unknown> = {}): OrderLifecycleExport {
  return {
    orderId: "wf_0xab".padEnd(70, "0"),
    status: "completed",
    direction: "eth_to_xlm",
    hashlock: "0x" + "ab".repeat(32),
    srcChain: {
      chain: "ethereum",
      address: "0x1111111111111111111111111111111111111111",
      asset: "native",
      amount: "1000000000000000000",
      safetyDeposit: "10000000000000000",
      orderId: "src-123",
      lockTx: "0x" + "cc".repeat(32),
      lockBlock: 12345,
      timelock: 1700003600,
    },
    dstChain: {
      chain: "stellar",
      address: "GDST0000000000000000000000000000000000000000000000000000",
      asset: "native",
      amount: "10000000",
      orderId: "dst-456",
      lockTx: "tx-soroban",
      lockBlock: 999,
      timelock: 1700007200,
      resolver: "0x2222222222222222222222222222222222222222",
    },
    secret: {
      revealed: true,
      preimage: null,       // always null in exports
      revealedTx: "0x" + "dd".repeat(32),
    },
    timestamps: {
      createdAt: 1700000000,
      updatedAt: 1700001000,
      archivedAt: null,
    },
    events: [
      {
        type: "order.announced",
        timestamp: 1700000000,
        payload: { status: "announced", actor: "user" },
        requestId: "req-1",
      },
      {
        type: "order.src_locked",
        timestamp: 1700000500,
        payload: { txHash: "0x" + "ee".repeat(32), blockNumber: 12345 },
      },
    ],
    ...overrides,
  } as OrderLifecycleExport;
}

// ── Clean export passes ───────────────────────────────────────────────────────

describe("findExportViolations — clean export", () => {
  it("returns no violations for a canonical clean export", () => {
    const violations = findExportViolations(cleanExport());
    expect(violations).toEqual([]);
  });

  it("secret.preimage = null is allowed", () => {
    const exp = cleanExport();
    (exp.secret as any).preimage = null;
    expect(findExportViolations(exp)).toEqual([]);
  });

  it("events with no payload violations are allowed", () => {
    const exp = cleanExport();
    exp.events = [
      { type: "status.transitioned", timestamp: 1700000600, payload: { toStatus: "completed" } },
    ];
    expect(findExportViolations(exp)).toEqual([]);
  });
});

// ── Preimage / secret field violations ───────────────────────────────────────

describe("findExportViolations — secret field detection", () => {
  it("detects secret.preimage !== null as a violation", () => {
    const exp = cleanExport();
    (exp.secret as any).preimage = "0x" + "ab".repeat(32);
    const violations = findExportViolations(exp);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.some((v) => v.path === "secret.preimage")).toBe(true);
    expect(violations.find((v) => v.path === "secret.preimage")?.reason).toContain("SECRET");
  });

  it("detects top-level 'preimage' field as a violation", () => {
    const exp = { ...cleanExport(), preimage: "0x" + "ab".repeat(32) } as any;
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "preimage" && v.path === "preimage")).toBe(true);
  });

  it("detects 'preimage' nested inside event payload", () => {
    const exp = cleanExport();
    exp.events = [
      {
        type: "secret.revealed",
        timestamp: 1700001000,
        payload: {
          preimage: "0x" + "ab".repeat(32),
          txHash: "0xdeadbeef",
        },
      },
    ];
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "preimage")).toBe(true);
    expect(violations.find((v) => v.key === "preimage")!.path).toContain("events[0].payload");
  });

  it("detects 'preimage' nested inside an event payload array element", () => {
    const exp = cleanExport();
    exp.events = [
      {
        type: "batch",
        timestamp: 1700001000,
        payload: {
          items: [
            { step: 1 },
            { step: 2, preimage: "0x" + "ab".repeat(32) },
          ],
        },
      },
    ];
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "preimage")).toBe(true);
  });

  it("detects 'secret' field in event payload", () => {
    const exp = cleanExport();
    exp.events = [
      {
        type: "recovery",
        timestamp: 1700001000,
        payload: { secret: "rawvalue", status: "ok" },
      },
    ];
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "secret")).toBe(true);
  });
});

// ── All DENIED_EXPORT_FIELDS are individually detected ────────────────────────

describe("findExportViolations — all denied fields detected at top level", () => {
  for (const [field, reason] of DENIED_EXPORT_FIELDS) {
    it(`detects denied field "${field}" at top level`, () => {
      const exp = { ...cleanExport(), [field]: "some-value" } as any;
      const violations = findExportViolations(exp);
      const v = violations.find((x) => x.key === field);
      expect(v).toBeDefined();
      expect(v!.reason).toContain(reason.split(" — ")[0]); // classification prefix
    });
  }
});

// ── All DENIED_EXPORT_FIELDS are detected in event payloads ──────────────────

describe("findExportViolations — all denied fields detected in event payload", () => {
  for (const [field] of DENIED_EXPORT_FIELDS) {
    it(`detects denied field "${field}" in event payload`, () => {
      const exp = cleanExport();
      exp.events = [
        {
          type: "test.event",
          timestamp: 1700001000,
          payload: { [field]: "injected-value", normalField: "ok" },
        },
      ];
      const violations = findExportViolations(exp);
      expect(violations.some((v) => v.key === field)).toBe(true);
    });
  }
});

// ── Internal field detection ──────────────────────────────────────────────────

describe("findExportViolations — internal fields are denied", () => {
  it("rejects preimageEncVersion at top level", () => {
    const exp = { ...cleanExport(), preimageEncVersion: 1 } as any;
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "preimageEncVersion")).toBe(true);
    expect(violations.find((v) => v.key === "preimageEncVersion")!.reason).toContain("INTERNAL");
  });

  it("rejects raw database row id at top level", () => {
    const exp = { ...cleanExport(), id: 42 } as any;
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "id")).toBe(true);
    expect(violations.find((v) => v.key === "id")!.reason).toContain("INTERNAL");
  });

  it("rejects lastEthBlock at top level", () => {
    const exp = { ...cleanExport(), lastEthBlock: 12345 } as any;
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "lastEthBlock")).toBe(true);
  });

  it("rejects lastSorobanLedger at top level", () => {
    const exp = { ...cleanExport(), lastSorobanLedger: 999 } as any;
    expect(findExportViolations(exp).some((v) => v.key === "lastSorobanLedger")).toBe(true);
  });

  it("rejects lastSolanaSlot at top level", () => {
    const exp = { ...cleanExport(), lastSolanaSlot: 777 } as any;
    expect(findExportViolations(exp).some((v) => v.key === "lastSolanaSlot")).toBe(true);
  });
});

// ── Unrecognised (new) fields are caught as NOT_IN_ALLOWLIST ─────────────────

describe("findExportViolations — unrecognised future fields", () => {
  it("rejects an unrecognised top-level field that is not in DENIED", () => {
    const exp = { ...cleanExport(), resolverSigner: "0xabc" } as any;
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "resolverSigner" && v.reason === "NOT_IN_ALLOWLIST")).toBe(true);
  });

  it("rejects an unrecognised field inside srcChain", () => {
    const exp = cleanExport();
    (exp.srcChain as any).internalCursor = 999;
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "internalCursor")).toBe(true);
    expect(violations.find((v) => v.key === "internalCursor")!.path).toBe("srcChain.internalCursor");
  });

  it("rejects an unrecognised field inside dstChain", () => {
    const exp = cleanExport();
    (exp.dstChain as any).signerKey = "0xsecret";
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "signerKey")).toBe(true);
  });

  it("rejects an unrecognised field inside timestamps", () => {
    const exp = cleanExport();
    (exp.timestamps as any).processedAt = 1700002000;
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "processedAt")).toBe(true);
  });

  it("rejects an unrecognised field inside secret object", () => {
    const exp = cleanExport();
    (exp.secret as any).encryptedBlob = "base64data";
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "encryptedBlob")).toBe(true);
  });

  it("rejects an unrecognised key on an event object", () => {
    const exp = cleanExport();
    exp.events = [
      {
        type: "order.announced",
        timestamp: 1700000000,
        payload: {},
        requestId: "r1",
        internalTag: "debug-only",
      } as any,
    ];
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "internalTag")).toBe(true);
  });
});

// ── Nested deep scan ──────────────────────────────────────────────────────────

describe("findExportViolations — deep nesting in event payloads", () => {
  it("detects preimage three levels deep inside a payload", () => {
    const exp = cleanExport();
    exp.events = [
      {
        type: "recovery.batch",
        timestamp: 1700001000,
        payload: {
          batch: {
            items: [
              { orderId: "x", details: { preimage: "0x" + "ab".repeat(32) } },
            ],
          },
        },
      },
    ];
    const violations = findExportViolations(exp);
    expect(violations.some((v) => v.key === "preimage")).toBe(true);
  });
});

// ── assertExportPayloadClean ──────────────────────────────────────────────────

describe("assertExportPayloadClean", () => {
  it("does not throw for a clean export", () => {
    expect(() => assertExportPayloadClean(cleanExport())).not.toThrow();
  });

  it("throws ExportAllowlistViolationError when violations are found", () => {
    const exp = { ...cleanExport(), preimage: "0x" + "ab".repeat(32) } as any;
    expect(() => assertExportPayloadClean(exp)).toThrow(ExportAllowlistViolationError);
  });

  it("thrown error lists all violations in its message", () => {
    const exp = {
      ...cleanExport(),
      preimage: "0xsecret",
      lastEthBlock: 100,
    } as any;
    try {
      assertExportPayloadClean(exp);
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ExportAllowlistViolationError);
      const e = err as ExportAllowlistViolationError;
      expect(e.violations.length).toBeGreaterThanOrEqual(2);
      expect(e.message).toContain("preimage");
      expect(e.message).toContain("lastEthBlock");
    }
  });

  it("thrown error includes violations array with path and reason", () => {
    const exp = { ...cleanExport(), preimage: "0xsecret" } as any;
    try {
      assertExportPayloadClean(exp);
    } catch (err) {
      const e = err as ExportAllowlistViolationError;
      const v = e.violations.find((x) => x.key === "preimage");
      expect(v).toBeDefined();
      expect(v!.path).toBe("preimage");
      expect(v!.reason).toContain("SECRET");
    }
  });
});

// ── Bulk export scan ──────────────────────────────────────────────────────────

describe("bulk export allowlist scanning", () => {
  it("clean batch of exports passes without any violations", () => {
    const exports = [cleanExport(), cleanExport(), cleanExport()];
    const allViolations = exports.flatMap((e) => findExportViolations(e));
    expect(allViolations).toEqual([]);
  });

  it("detects one dirty export among many clean ones", () => {
    const dirtyExport = { ...cleanExport(), preimage: "0xsecret" } as any;
    const exports = [cleanExport(), cleanExport(), dirtyExport, cleanExport()];
    const violations = exports.flatMap((e, i) =>
      findExportViolations(e).map((v) => ({ ...v, exportIndex: i }))
    );
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.every((v) => v.exportIndex === 2)).toBe(true);
  });
});

// ── EXPORT_TOP_LEVEL_ALLOWLIST completeness ───────────────────────────────────

describe("allowlist completeness", () => {
  it("all OrderLifecycleExport top-level keys are in the allowlist", () => {
    // The canonical clean export must have exactly the keys in the allowlist
    // (minus any optional keys). This test ensures the allowlist was written
    // against the actual interface, not against an older version.
    const exp = cleanExport();
    const topLevelKeys = Object.keys(exp);
    for (const key of topLevelKeys) {
      expect(EXPORT_TOP_LEVEL_ALLOWLIST.has(key)).toBe(true);
    }
  });

  it("every key in the allowlist appears in the canonical export (no phantom entries)", () => {
    const exp = cleanExport();
    const topLevelKeys = new Set(Object.keys(exp));
    for (const key of EXPORT_TOP_LEVEL_ALLOWLIST) {
      // Events and timestamps can be empty arrays/null so just check key presence
      expect(topLevelKeys.has(key)).toBe(true);
    }
  });
});
