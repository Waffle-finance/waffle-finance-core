import { describe, it, expect } from "vitest";
import {
  CURSOR_FORMAT_VERSION,
  InvalidCursorError,
  decodeAuditCursor,
  decodeOrderHistoryCursor,
  encodeAuditCursor,
  encodeOrderHistoryCursor,
  fingerprintQueryContext,
  type AuditCursorContext,
  type OrderHistoryCursorContext,
} from "../src/persistence/pagination-cursor.js";

const ADDR_A = "0x742d35Cc6634C0532925a3b8d2A3E5ac6cf7d7d5";
const ADDR_B = "0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF";

describe("pagination-cursor", () => {
  const baseOrderContext: OrderHistoryCursorContext = {
    scope: "orders_history",
    address: ADDR_A,
  };

  it("keeps encoded cursor opaque and stable across calls with the same format version", () => {
    const cursor1 = encodeOrderHistoryCursor({ createdAt: 1700000000, id: 42 }, baseOrderContext);
    const cursor2 = encodeOrderHistoryCursor(
      { createdAt: 1700000000, id: 42 },
      {
        scope: "orders_history",
        address: ADDR_A.toLowerCase(),
        status: null,
        direction: null,
        sort: "created_at_desc",
        createdAfter: null,
        createdBefore: null,
      },
    );

    expect(cursor1).toBe(cursor2);
    expect(cursor1).not.toContain(ADDR_A.toLowerCase());
    expect(cursor1).not.toContain("created_at_desc");
    expect(cursor1).toMatch(/^[A-Za-z0-9_-]+$/);

    const decoded = decodeOrderHistoryCursor(cursor1, baseOrderContext);
    expect(decoded).toEqual({ createdAt: 1700000000, id: 42 });
  });

  it("produces deterministic fingerprints independent of object key order", () => {
    const fp1 = fingerprintQueryContext({
      scope: "orders_history",
      address: ADDR_A,
      status: "completed",
      direction: "eth_to_xlm",
      sort: "created_at_desc",
      createdAfter: 100,
      createdBefore: 200,
    });
    const fp2 = fingerprintQueryContext({
      createdBefore: 200,
      createdAfter: 100,
      sort: "created_at_desc",
      direction: "eth_to_xlm",
      status: "completed",
      address: ADDR_A.toLowerCase(),
      scope: "orders_history",
    });

    expect(fp1).toBe(fp2);
  });

  it.each<[string, Partial<OrderHistoryCursorContext>]>([
    ["address", { address: ADDR_B }],
    ["status", { status: "completed" }],
    ["direction", { direction: "xlm_to_eth" }],
    ["sort", { sort: "created_at_asc" }],
    ["createdAfter", { createdAfter: 1700000000 }],
    ["createdBefore", { createdBefore: 1700001000 }],
  ])("rejects order cursor reuse when %s filter changes", (_field, override) => {
    const cursor = encodeOrderHistoryCursor(
      { createdAt: 1700000000, id: 42 },
      {
        scope: "orders_history",
        address: ADDR_A,
        status: "announced",
        direction: "eth_to_xlm",
        sort: "created_at_desc",
        createdAfter: 1699999000,
        createdBefore: 1700002000,
      },
    );

    const mismatched: OrderHistoryCursorContext = {
      scope: "orders_history",
      address: ADDR_A,
      status: "announced",
      direction: "eth_to_xlm",
      sort: "created_at_desc",
      createdAfter: 1699999000,
      createdBefore: 1700002000,
      ...override,
    };

    try {
      decodeOrderHistoryCursor(cursor, mismatched);
      expect.unreachable("expected InvalidCursorError");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidCursorError);
      expect((err as InvalidCursorError).reason).toBe("context_mismatch");
      expect((err as Error).message).toContain("Invalid cursor");
    }
  });

  it("rejects audit cursor reuse when orderId, eventTypes, since, or until differ", () => {
    const auditContext: AuditCursorContext = {
      scope: "audit",
      orderId: "wf_0x" + "a".repeat(64),
      eventTypes: ["status.transitioned", "order.announced"],
      since: 1000,
      until: 2000,
    };
    const cursor = encodeAuditCursor({ afterId: 10 }, auditContext);

    // Reordering equivalent eventTypes still succeeds
    expect(
      decodeAuditCursor(cursor, {
        ...auditContext,
        eventTypes: ["order.announced", "status.transitioned"],
      }),
    ).toEqual({ afterId: 10 });

    const mismatches: AuditCursorContext[] = [
      { ...auditContext, orderId: "wf_0x" + "b".repeat(64) },
      { ...auditContext, eventTypes: ["order.announced"] },
      { ...auditContext, since: 1001 },
      { ...auditContext, until: 1999 },
    ];
    for (const ctx of mismatches) {
      expect(() => decodeAuditCursor(cursor, ctx)).toThrow(InvalidCursorError);
    }
  });

  it("rejects cursors encoded with an unsupported format version", () => {
    const futureVersionPayload = Buffer.from(
      JSON.stringify({
        v: CURSOR_FORMAT_VERSION + 1,
        ctx: fingerprintQueryContext(baseOrderContext),
        pos: { createdAt: 1700000000, id: 1 },
      }),
      "utf8",
    ).toString("base64url");

    try {
      decodeOrderHistoryCursor(futureVersionPayload, baseOrderContext);
      expect.unreachable("expected InvalidCursorError");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidCursorError);
      expect((err as InvalidCursorError).reason).toBe("unsupported_version");
    }
  });

  it("supports HMAC signing and seamless key rotation", () => {
    const oldKey = "old-cursor-secret-key";
    const newKey = "new-cursor-secret-key";

    const cursorFromOldKey = encodeOrderHistoryCursor(
      { createdAt: 1700000000, id: 7 },
      baseOrderContext,
      { currentKey: oldKey },
    );
    expect(cursorFromOldKey.includes(".")).toBe(true);

    // Accepted during rotation when oldKey is listed in previousKeys
    expect(
      decodeOrderHistoryCursor(cursorFromOldKey, baseOrderContext, {
        currentKey: newKey,
        previousKeys: [oldKey],
      }),
    ).toEqual({ createdAt: 1700000000, id: 7 });

    // Rejected after oldKey is retired
    expect(() =>
      decodeOrderHistoryCursor(cursorFromOldKey, baseOrderContext, {
        currentKey: newKey,
      }),
    ).toThrow(InvalidCursorError);

    // Rejected when signature is tampered
    const [payload, sig] = cursorFromOldKey.split(".");
    const tamperedSig = sig!.slice(0, -1) + (sig!.endsWith("A") ? "B" : "A");
    expect(() =>
      decodeOrderHistoryCursor(`${payload}.${tamperedSig}`, baseOrderContext, {
        currentKey: oldKey,
      }),
    ).toThrow(InvalidCursorError);

    // Unsigned cursor rejected when signing keys are configured
    const unsigned = encodeOrderHistoryCursor({ createdAt: 1700000000, id: 7 }, baseOrderContext);
    expect(() =>
      decodeOrderHistoryCursor(unsigned, baseOrderContext, { currentKey: newKey }),
    ).toThrow(InvalidCursorError);
  });

  it("rejects empty, malformed, negative, and non-integer positions", () => {
    expect(() => decodeOrderHistoryCursor("", baseOrderContext)).toThrow(InvalidCursorError);
    expect(() => decodeOrderHistoryCursor("not!base64", baseOrderContext)).toThrow(
      InvalidCursorError,
    );

    const ctx = fingerprintQueryContext(baseOrderContext);
    const badPositions = [
      { createdAt: -1, id: 1 },
      { createdAt: 100, id: 1.5 },
      { createdAt: "100", id: 1 },
      null,
    ];
    for (const pos of badPositions) {
      const encoded = Buffer.from(
        JSON.stringify({ v: CURSOR_FORMAT_VERSION, ctx, pos }),
        "utf8",
      ).toString("base64url");
      expect(() => decodeOrderHistoryCursor(encoded, baseOrderContext)).toThrow(
        InvalidCursorError,
      );
    }
  });
});
