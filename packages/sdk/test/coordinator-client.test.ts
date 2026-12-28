/**
 * Tests for CoordinatorClient — the one coordinator surface that talks to a
 * real HTTP transport. Other coordinator tests (history-client.test.ts,
 * subscription.test.ts) stub this class out entirely, so its own fetch
 * wiring, response parsing, and error-mapping logic had no dedicated
 * coverage. This file closes that gap: happy path plus the malformed/
 * unexpected-response shapes a live coordinator can actually produce.
 *
 * All assertions go through the public CoordinatorClient API (method calls,
 * thrown error types/fields) — never through private fields — so these
 * tests hold even if the internal request/response plumbing is refactored.
 */
import { describe, it, expect, vi } from "vitest";
import { CoordinatorClient } from "../src/coordinator/client.js";
import {
  CoordinatorApiError,
  CoordinatorNetworkError,
  CoordinatorParseError,
  CoordinatorTimeoutError,
  CoordinatorValidationError,
} from "../src/coordinator/errors.js";
import {
  announcedOrder,
  partialSrcLockedOrder,
  errorEnvelope,
  malformedErrorBody,
  mixedChainHistoryPage,
  ETH_ADDR,
  XLM_ADDR,
  HASHLOCK_A,
} from "./fixtures/coordinator-responses.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function client(fetcher: typeof fetch, extra: Partial<{ timeoutMs: number; operatorKey: string }> = {}) {
  return new CoordinatorClient({ baseUrl: "https://coordinator.example", fetcher, ...extra });
}

const VALID_ANNOUNCE = {
  direction: "eth_to_xlm" as const,
  hashlock: HASHLOCK_A,
  srcChain: "ethereum" as const,
  srcAddress: ETH_ADDR,
  srcAsset: "native",
  srcAmount: "1000000000000000000",
  srcSafetyDeposit: "1000000000000000",
  dstChain: "stellar" as const,
  dstAddress: XLM_ADDR,
  dstAsset: "native",
  dstAmount: "100000000",
};

describe("CoordinatorClient — announceOrder", () => {
  it("returns the created order on 201", async () => {
    const order = announcedOrder();
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(201, order));
    const c = client(fetcher as unknown as typeof fetch);

    const result = await c.announceOrder(VALID_ANNOUNCE);

    expect(result.id).toBe(order.id);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://coordinator.example/api/orders/announce");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toMatchObject({ direction: "eth_to_xlm" });
  });

  it("rejects locally invalid requests without making a network call", async () => {
    const fetcher = vi.fn();
    const c = client(fetcher as unknown as typeof fetch);

    await expect(
      c.announceOrder({ ...VALID_ANNOUNCE, hashlock: "not-hex" })
    ).rejects.toBeInstanceOf(CoordinatorValidationError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("wraps a 409 conflict as CoordinatorApiError with the coordinator's code and retryable hint", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponse(409, errorEnvelope({ error: "order_conflict", message: "duplicate hashlock", retryable: false })));
    const c = client(fetcher as unknown as typeof fetch);

    const err = await c.announceOrder(VALID_ANNOUNCE).catch((e) => e);

    expect(err).toBeInstanceOf(CoordinatorApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("order_conflict");
    expect(err.retryable).toBe(false);
  });

  it("falls back to unknown_error when a non-2xx body isn't a valid error envelope", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(500, malformedErrorBody()));
    const c = client(fetcher as unknown as typeof fetch);

    const err = await c.announceOrder(VALID_ANNOUNCE).catch((e) => e);

    expect(err).toBeInstanceOf(CoordinatorApiError);
    expect(err.status).toBe(500);
    expect(err.code).toBe("unknown_error");
  });

  it("wraps a response body that isn't valid JSON as CoordinatorParseError", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response("<html>not json</html>", { status: 200 })
    );
    const c = client(fetcher as unknown as typeof fetch);

    await expect(c.announceOrder(VALID_ANNOUNCE)).rejects.toBeInstanceOf(CoordinatorParseError);
  });

  it("wraps a fetch-level failure (network down) as CoordinatorNetworkError", async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    const c = client(fetcher as unknown as typeof fetch);

    const err = await c.announceOrder(VALID_ANNOUNCE).catch((e) => e);

    expect(err).toBeInstanceOf(CoordinatorNetworkError);
    expect(err.message).toContain("fetch failed");
    expect(err.operationOutcomeUnknown).toBe(true);
  });

  it("marks an aborted mutation as timed out with an unknown outcome", async () => {
    const fetcher = vi.fn((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        );
      })
    );
    const c = client(fetcher as unknown as typeof fetch, { timeoutMs: 5 });

    const err = await c.announceOrder(VALID_ANNOUNCE).catch((error) => error);

    expect(err).toBeInstanceOf(CoordinatorTimeoutError);
    expect(err.operationOutcomeUnknown).toBe(true);
    expect(err.message).toContain("reconcile its current state");
  });

  it("marks the server's ambiguous mutation timeout as unknown", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      jsonResponse(504, {
        error: "mutation_outcome_unknown",
        message: "The mutation may still have committed",
        retryable: false,
        outcome: "unknown",
      })
    );
    const c = client(fetcher as unknown as typeof fetch);

    const err = await c.announceOrder(VALID_ANNOUNCE).catch((error) => error);

    expect(err).toBeInstanceOf(CoordinatorApiError);
    expect(err.code).toBe("mutation_outcome_unknown");
    expect(err.operationOutcomeUnknown).toBe(true);
    expect(err.retryable).toBe(false);
  });

  it("includes an operator bearer token when configured", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(201, announcedOrder()));
    const c = client(fetcher as unknown as typeof fetch, { operatorKey: "secret-token" });

    await c.announceOrder(VALID_ANNOUNCE);

    const [, init] = fetcher.mock.calls[0]!;
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer secret-token");
  });
});

describe("CoordinatorClient — getOrder", () => {
  it("returns the order on 200", async () => {
    const order = partialSrcLockedOrder();
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(200, order));
    const c = client(fetcher as unknown as typeof fetch);

    const result = await c.getOrder(order.id);
    expect(result?.status).toBe("src_locked");
  });

  it("reuses the cached order on 304 without parsing an empty body", async () => {
    const order = partialSrcLockedOrder();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(order), {
          status: 200,
          headers: { "content-type": "application/json", etag: 'W/"order-v1"' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const c = client(fetcher as unknown as typeof fetch);

    const initial = await c.getOrder(order.id);
    const unchanged = await c.getOrder(order.id);

    expect(unchanged).toBe(initial);
    const [, init] = fetcher.mock.calls[1]!;
    expect((init.headers as Record<string, string>)["If-None-Match"]).toBe('W/"order-v1"');
  });

  it("returns null on 404 instead of throwing", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(404, errorEnvelope()));
    const c = client(fetcher as unknown as typeof fetch);

    await expect(c.getOrder("wf_missing")).resolves.toBeNull();
  });

  it("throws CoordinatorValidationError for an empty publicId without calling fetch", async () => {
    const fetcher = vi.fn();
    const c = client(fetcher as unknown as typeof fetch);

    await expect(c.getOrder("")).rejects.toBeInstanceOf(CoordinatorValidationError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("still throws CoordinatorApiError for non-404 error statuses", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(503, errorEnvelope({ error: "unavailable", message: "try later", retryable: true })));
    const c = client(fetcher as unknown as typeof fetch);

    const err = await c.getOrder("wf_x").catch((e) => e);
    expect(err).toBeInstanceOf(CoordinatorApiError);
    expect(err.status).toBe(503);
    expect(err.retryable).toBe(true);
  });
});

describe("CoordinatorClient — getOrderRecoveryContext", () => {
  it("fetches the typed allowlisted endpoint and returns null for a missing order", async () => {
    const context = {
      id: `wf_${HASHLOCK_A}`,
      direction: "eth_to_xlm",
      status: "src_locked",
      isRefundable: true,
      hashlock: HASHLOCK_A,
      src: {
        chain: "ethereum",
        address: ETH_ADDR,
        asset: "native",
        amount: "1000000000000000000",
        safetyDeposit: "1000000000000000",
        orderId: "src-order",
        lockTx: "0xsrc",
        lockBlock: 123,
        timelock: 456,
      },
      dst: {
        chain: "stellar",
        address: XLM_ADDR,
        asset: "native",
        amount: "100000000",
        orderId: null,
        lockTx: null,
        lockBlock: null,
        timelock: null,
      },
      secret: { revealed: false, revealedTx: null },
      resolver: null,
      createdAt: 1000,
      updatedAt: 2000,
    };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, context))
      .mockResolvedValueOnce(jsonResponse(404, errorEnvelope()));
    const c = client(fetcher as unknown as typeof fetch);

    await expect(c.getOrderRecoveryContext(context.id)).resolves.toEqual(context);
    await expect(c.getOrderRecoveryContext("wf_missing")).resolves.toBeNull();
    expect(String(fetcher.mock.calls[0]![0])).toBe(
      `https://coordinator.example/api/orders/${encodeURIComponent(context.id)}/recovery-context`
    );
  });
});

describe("CoordinatorClient — getHistory", () => {
  it("reuses cached history on 304 without parsing an empty body", async () => {
    const page = mixedChainHistoryPage();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(page), {
          status: 200,
          headers: { "content-type": "application/json", etag: '"history-v1"' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const c = client(fetcher as unknown as typeof fetch);

    const initial = await c.getHistory({ address: ETH_ADDR });
    const unchanged = await c.getHistory({ address: ETH_ADDR });

    expect(unchanged).toBe(initial);
    const [, init] = fetcher.mock.calls[1]!;
    expect((init.headers as Record<string, string>)["If-None-Match"]).toBe('"history-v1"');
  });

  it("builds query params for cursor pagination and returns a mixed-chain page", async () => {
    const page = mixedChainHistoryPage();
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(200, page));
    const c = client(fetcher as unknown as typeof fetch);

    const result = await c.getHistory({ address: ETH_ADDR, limit: 10, cursor: "abc123" });

    expect(result.transactions).toHaveLength(3);
    expect(result.transactions.map((t) => t.direction)).toEqual([
      "eth_to_xlm",
      "eth_to_sol",
      "sol_to_eth",
    ]);
    const [url] = fetcher.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.searchParams.get("address")).toBe(ETH_ADDR);
    expect(parsed.searchParams.get("limit")).toBe("10");
    expect(parsed.searchParams.get("cursor")).toBe("abc123");
  });

  it("falls back to offset pagination when no cursor is given", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      jsonResponse(200, { transactions: [], pagination: { limit: 50, offset: 20, count: 0 } })
    );
    const c = client(fetcher as unknown as typeof fetch);

    await c.getHistory({ address: ETH_ADDR, offset: 20 });

    const [url] = fetcher.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.searchParams.get("offset")).toBe("20");
    expect(parsed.searchParams.has("cursor")).toBe(false);
  });

  it("rejects a missing address without calling fetch", async () => {
    const fetcher = vi.fn();
    const c = client(fetcher as unknown as typeof fetch);

    await expect(c.getHistory({ address: "" })).rejects.toBeInstanceOf(CoordinatorValidationError);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("CoordinatorClient — revealSecret / getSecret", () => {
  it("validates required fields locally before sending", async () => {
    const fetcher = vi.fn();
    const c = client(fetcher as unknown as typeof fetch);

    await expect(
      c.revealSecret({ publicId: "", preimage: "0xaa", txHash: "0xbb" })
    ).rejects.toBeInstanceOf(CoordinatorValidationError);
    await expect(
      c.revealSecret({ publicId: "wf_x", preimage: "not-hex", txHash: "0xbb" })
    ).rejects.toBeInstanceOf(CoordinatorValidationError);
    await expect(
      c.revealSecret({ publicId: "wf_x", preimage: "0xaa", txHash: "" })
    ).rejects.toBeInstanceOf(CoordinatorValidationError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reveals successfully", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    const c = client(fetcher as unknown as typeof fetch);

    await expect(
      c.revealSecret({ publicId: "wf_x", preimage: "0xaa", txHash: "0xbb" })
    ).resolves.toEqual({ ok: true });
  });

  it("returns null from getSecret when not yet revealed (404)", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(404, errorEnvelope()));
    const c = client(fetcher as unknown as typeof fetch);

    await expect(c.getSecret("wf_x")).resolves.toBeNull();
  });
});

describe("CoordinatorClient — health/readiness pass-through", () => {
  it("returns the health payload as-is", async () => {
    const payload = {
      status: "ok" as const,
      service: "coordinator",
      version: "1.2.3",
      uptimeSeconds: 42,
      timestamp: "2026-01-01T00:00:00.000Z",
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(200, payload));
    const c = client(fetcher as unknown as typeof fetch);

    await expect(c.getHealth()).resolves.toEqual(payload);
  });

  it("returns a degraded readiness payload with failing checks", async () => {
    const payload = {
      status: "degraded" as const,
      service: "coordinator",
      version: "1.2.3",
      uptimeSeconds: 42,
      timestamp: "2026-01-01T00:00:00.000Z",
      checks: [{ name: "database", ok: false, detail: "connection refused" }],
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(200, payload));
    const c = client(fetcher as unknown as typeof fetch);

    const result = await c.getReadiness();
    expect(result.status).toBe("degraded");
    expect(result.checks[0]?.ok).toBe(false);
  });
});

describe("CoordinatorClient — pagination limit enforcement", () => {
  it.each([0, -1, 1.5, 201, Number.NaN])("rejects invalid limit=%s locally without calling fetch", async (limit) => {
    const fetcher = vi.fn();
    const c = client(fetcher as unknown as typeof fetch);

    await expect(
      c.getHistory({ address: ETH_ADDR, limit }),
    ).rejects.toBeInstanceOf(CoordinatorValidationError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([1, 200])("accepts boundary limit=%s", async (limit) => {
    const fetcher = vi.fn().mockResolvedValue(
      jsonResponse(200, { transactions: [], pagination: { limit, offset: 0, count: 0 } }),
    );
    const c = client(fetcher as unknown as typeof fetch);

    await c.getHistory({ address: ETH_ADDR, limit });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url] = fetcher.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get("limit")).toBe(String(limit));
  });
});

describe("CoordinatorClient — deprecation diagnostics", () => {
  it("does not invoke onDeprecation for active responses without deprecation headers", async () => {
    const onDeprecation = vi.fn();
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(announcedOrder()), {
        status: 200,
        headers: { "content-type": "application/json", "X-API-Version": "v1" },
      }),
    );
    const c = new CoordinatorClient({
      baseUrl: "https://coordinator.example",
      fetcher: fetcher as unknown as typeof fetch,
      onDeprecation,
    });

    const order = await c.getOrder("wf_x");
    expect(order).not.toBeNull();
    expect(onDeprecation).not.toHaveBeenCalled();
  });

  it("surfaces deprecation and sunset metadata without failing valid 2xx responses", async () => {
    const onDeprecation = vi.fn();
    const sunsetDate = "Wed, 01 Jul 2026 00:00:00 GMT";
    const order = announcedOrder();
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(order), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "X-API-Version": "v1",
          Deprecation: "@1767225600",
          Sunset: sunsetDate,
          Link: '<https://docs.example/deprecations/v1>; rel="deprecation", </api/v2/orders>; rel="successor-version"',
          "X-Api-Warning": "Migrate to v2",
          "X-Api-Deprecated": "2026-07-01T00:00:00.000Z",
        },
      }),
    );
    const c = new CoordinatorClient({
      baseUrl: "https://coordinator.example",
      fetcher: fetcher as unknown as typeof fetch,
      onDeprecation,
    });

    const result = await c.getOrder(order.id);
    expect(result?.id).toBe(order.id);
    expect(onDeprecation).toHaveBeenCalledTimes(1);
    const info = onDeprecation.mock.calls[0]![0];
    expect(info).toMatchObject({
      method: "GET",
      status: 200,
      apiVersion: "v1",
      deprecation: "@1767225600",
      sunset: sunsetDate,
      warning: "Migrate to v2",
      legacyDeprecated: "2026-07-01T00:00:00.000Z",
      links: {
        deprecation: "https://docs.example/deprecations/v1",
        successorVersion: "/api/v2/orders",
      },
    });
    expect(info.deprecatedAt?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(info.sunsetAt?.toUTCString()).toBe(sunsetDate);
  });

  it("does not fail valid requests when deprecation header dates are malformed or callback throws", async () => {
    const onDeprecation = vi.fn(() => {
      throw new Error("diagnostic sink failure");
    });
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(errorEnvelope()), {
        status: 404,
        headers: {
          "content-type": "application/json",
          Deprecation: "@not-a-timestamp",
          Sunset: "not-a-date",
        },
      }),
    );
    const c = new CoordinatorClient({
      baseUrl: "https://coordinator.example",
      fetcher: fetcher as unknown as typeof fetch,
      onDeprecation,
    });

    await expect(c.getOrder("wf_missing")).resolves.toBeNull();
    expect(onDeprecation).toHaveBeenCalledTimes(1);
    expect(onDeprecation.mock.calls[0]![0].deprecatedAt).toBeNull();
    expect(onDeprecation.mock.calls[0]![0].sunsetAt).toBeNull();
  });
});

