import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import {
  API_VERSION_LIFECYCLE,
  apiVersionMiddleware,
  buildDeprecationHeaders,
  getApiLifecycle,
  getApiVersion,
  parseApiVersion,
} from "../src/server/versioning.js";

function makeVersionedApp(options?: Parameters<typeof apiVersionMiddleware>[0]) {
  const app = express();
  app.use(apiVersionMiddleware(options));
  app.get("/api/orders/:id", (req, res) => {
    res.json({
      id: req.params.id,
      version: getApiVersion(req),
      lifecycleStatus: getApiLifecycle(req).status,
    });
  });
  app.get("/api/legacy", (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

describe("coordinator API versioning & deprecation metadata", () => {
  it("parses supported API versions and defaults unknown versions to v1", () => {
    expect(parseApiVersion("application/vnd.waffle.v1+json")).toBe("v1");
    expect(parseApiVersion("application/vnd.waffle.v2+json")).toBe("v2");
    expect(parseApiVersion("application/vnd.waffle.v99+json")).toBe("v1");
    expect(parseApiVersion("application/json")).toBe("v1");
    expect(parseApiVersion(undefined)).toBe("v1");
  });

  it("emits no deprecation headers for active endpoints and keeps defaults active", async () => {
    expect(API_VERSION_LIFECYCLE.v1.status).toBe("active");
    expect(buildDeprecationHeaders({ status: "active" })).toEqual({});

    const app = makeVersionedApp();
    const res = await request(app).get("/api/orders/wf_0xabc").expect(200);

    expect(res.body).toEqual({
      id: "wf_0xabc",
      version: "v1",
      lifecycleStatus: "active",
    });
    expect(res.headers["x-api-version"]).toBe("v1");
    expect(res.headers["deprecation"]).toBeUndefined();
    expect(res.headers["sunset"]).toBeUndefined();
    expect(res.headers["link"]).toBeUndefined();
    expect(res.headers["x-api-deprecated"]).toBeUndefined();
    expect(res.headers["x-api-warning"]).toBeUndefined();
  });

  it("emits machine-readable deprecation headers for deprecated version without changing body", async () => {
    const deprecatedAt = "2026-01-01T00:00:00.000Z";
    const sunsetAt = "2026-07-01T00:00:00.000Z";
    const app = makeVersionedApp({
      versionLifecycle: {
        v1: {
          status: "deprecated",
          deprecatedAt,
          sunsetAt,
          successor: "https://api.waffle.finance/v2/orders",
          deprecationUrl: "https://docs.waffle.finance/api/deprecations/v1",
          message: "v1 is deprecated; migrate to v2",
        },
      },
    });

    const res = await request(app)
      .get("/api/orders/wf_0xabc")
      .set("Accept", "application/vnd.waffle.v1+json")
      .expect(200);

    expect(res.body).toEqual({
      id: "wf_0xabc",
      version: "v1",
      lifecycleStatus: "deprecated",
    });
    expect(res.headers["x-api-version"]).toBe("v1");
    expect(res.headers["deprecation"]).toBe("@1767225600");
    expect(res.headers["sunset"]).toBe(new Date(sunsetAt).toUTCString());
    expect(res.headers["link"]).toContain(
      '<https://docs.waffle.finance/api/deprecations/v1>; rel="deprecation"',
    );
    expect(res.headers["link"]).toContain(
      '<https://api.waffle.finance/v2/orders>; rel="successor-version"',
    );
    expect(res.headers["x-api-deprecated"]).toBe(sunsetAt);
    expect(res.headers["x-api-warning"]).toBe("v1 is deprecated; migrate to v2");
  });

  it("supports per-route deprecation while leaving other routes active", async () => {
    const app = makeVersionedApp({
      routeLifecycles: [
        {
          method: "GET",
          path: "/api/legacy",
          lifecycle: {
            status: "deprecated",
            message: "Use /api/orders/:id instead",
            successor: "/api/orders/:id",
          },
        },
      ],
    });

    const legacyRes = await request(app).get("/api/legacy").expect(200);
    expect(legacyRes.body).toEqual({ ok: true });
    expect(legacyRes.headers["deprecation"]).toBe("true");
    expect(legacyRes.headers["link"]).toBe('</api/orders/:id>; rel="successor-version"');
    expect(legacyRes.headers["x-api-warning"]).toBe("Use /api/orders/:id instead");

    const activeRes = await request(app).get("/api/orders/wf_0x123").expect(200);
    expect(activeRes.headers["deprecation"]).toBeUndefined();
    expect(activeRes.headers["sunset"]).toBeUndefined();
  });

  it("emits sunset headers and supports optional 410 Gone enforcement", async () => {
    const sunsetAt = "2026-06-01T00:00:00.000Z";
    const rules = [
      {
        path: "/api/legacy",
        lifecycle: {
          status: "sunset" as const,
          sunsetAt,
          successor: "/api/v2/orders",
          message: "This endpoint has been retired",
        },
      },
    ];

    const softApp = makeVersionedApp({ routeLifecycles: rules, enforceSunset: false });
    const softRes = await request(softApp).get("/api/legacy").expect(200);
    expect(softRes.body).toEqual({ ok: true });
    expect(softRes.headers["deprecation"]).toBe("true");
    expect(softRes.headers["sunset"]).toBe(new Date(sunsetAt).toUTCString());

    const strictApp = makeVersionedApp({ routeLifecycles: rules, enforceSunset: true });
    const strictRes = await request(strictApp).get("/api/legacy").expect(410);
    expect(strictRes.headers["deprecation"]).toBe("true");
    expect(strictRes.headers["sunset"]).toBe(new Date(sunsetAt).toUTCString());
    expect(strictRes.body).toEqual({
      error: "endpoint_sunset",
      message: "This endpoint has been retired",
      sunsetAt,
      successor: "/api/v2/orders",
    });
  });
});
