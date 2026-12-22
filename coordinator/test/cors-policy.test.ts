/**
 * @file cors-policy.test.ts
 *
 * Tests for the coordinator CORS origin policy.
 *
 * Covers:
 *
 * buildCorsOptions unit tests:
 *  - Public group: wildcard origin, credentials false
 *  - Public group: explicit allowlist, credentials false
 *  - User group: wildcard + production → origin false (same-origin only)
 *  - User group: wildcard + development → localhost origins reflected
 *  - User group: explicit allowlist → origin = list, credentials true
 *  - User group: empty allowlist → origin false
 *  - Operator group: same rules as user group
 *  - Credentials are NEVER true when origin is true (wildcard) for user/operator groups
 *
 * Integration tests via a real Express app:
 *  - Public endpoint: preflight from any origin returns 200 with ACAO header
 *  - Public endpoint: response has no credentials header (or false)
 *  - User endpoint: preflight from allowed origin returns 200 with ACAO + ACAC
 *  - User endpoint: preflight from disallowed origin returns 200 with no ACAO
 *  - User endpoint: preflight with no Origin header passes (no CORS headers added)
 *  - User endpoint: wildcard prod → cross-origin preflight gets no ACAO header
 *  - Operator endpoint: preflight from allowed origin returns ACAO + ACAC
 *  - Operator endpoint: preflight from disallowed origin returns no ACAO
 *  - Credentialed preflight from an explicitly listed origin succeeds
 *  - Credentialed preflight with wildcard + prod is never served ACAC: true
 */

import { describe, it, expect } from "vitest";
import request from "supertest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import pino from "pino";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import { OrderService } from "../src/services/order-service.js";
import { SecretService } from "../src/services/secret-service.js";
import { QuoteService } from "../src/services/quote-service.js";
import { createApp } from "../src/server/app.js";
import {
  buildCorsOptions,
  type CorsRouteGroup,
} from "../src/server/cors-policy.js";

const log = pino({ level: "silent" });

async function freshApp(corsOrigin: string, nodeEnv = "production") {
  const dir = mkdtempSync(resolve(tmpdir(), "waffle-cors-test-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  const ordersRepo = new OrdersRepository(db);
  const orders = new OrderService(ordersRepo, log);
  const secrets = new SecretService(orders, log);
  const quotes = new QuoteService(log);
  // Set NODE_ENV in process.env temporarily so cors-policy picks it up
  const original = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;
  const app = createApp({ log, corsOrigin, orders, secrets, quotes });
  process.env.NODE_ENV = original;
  return app;
}

// ── buildCorsOptions unit tests ───────────────────────────────────────────────

describe("buildCorsOptions — public group", () => {
  it("wildcard: origin is true (allow all), credentials is false", () => {
    const opts = buildCorsOptions("public", "*", "production") as any;
    expect(opts.origin).toBe(true);
    expect(opts.credentials).toBeFalsy();
  });

  it("explicit list: origin is the list, credentials is false", () => {
    const opts = buildCorsOptions("public", "https://app.example.com", "production") as any;
    expect(opts.origin).toContain("https://app.example.com");
    expect(opts.credentials).toBeFalsy();
  });

  it("methods include GET and HEAD (read-only operations)", () => {
    const opts = buildCorsOptions("public", "*", "production") as any;
    expect(opts.methods).toContain("GET");
    expect(opts.methods).toContain("HEAD");
  });
});

describe("buildCorsOptions — user group, production", () => {
  it("wildcard + production: origin is false (same-origin only)", () => {
    const opts = buildCorsOptions("user", "*", "production") as any;
    expect(opts.origin).toBe(false);
  });

  it("wildcard + production: credentials is false", () => {
    const opts = buildCorsOptions("user", "*", "production") as any;
    expect(opts.credentials).toBeFalsy();
  });

  it("explicit allowlist: origin is the list", () => {
    const opts = buildCorsOptions("user", "https://app.example.com,https://admin.example.com", "production") as any;
    expect(opts.origin).toContain("https://app.example.com");
    expect(opts.origin).toContain("https://admin.example.com");
  });

  it("explicit allowlist: credentials is true", () => {
    const opts = buildCorsOptions("user", "https://app.example.com", "production") as any;
    expect(opts.credentials).toBe(true);
  });

  it("empty corsOrigin: origin is false", () => {
    const opts = buildCorsOptions("user", "", "production") as any;
    expect(opts.origin).toBe(false);
  });

  it("empty corsOrigin: credentials is false", () => {
    const opts = buildCorsOptions("user", "", "production") as any;
    expect(opts.credentials).toBeFalsy();
  });
});

describe("buildCorsOptions — user group, development", () => {
  it("wildcard + development: returns a delegate function (not a plain object)", () => {
    const opts = buildCorsOptions("user", "*", "development");
    expect(typeof opts).toBe("function");
  });

  it("wildcard + development: localhost origin is allowed with credentials", () => {
    const delegate = buildCorsOptions("user", "*", "development") as any;
    delegate(
      { headers: { origin: "http://localhost:3000" } } as any,
      (err: unknown, options: any) => {
        expect(err).toBeNull();
        expect(options.origin).toBeTruthy();
        expect(options.credentials).toBe(true);
      },
    );
  });

  it("wildcard + development: non-localhost origin is blocked", () => {
    const delegate = buildCorsOptions("user", "*", "development") as any;
    delegate(
      { headers: { origin: "https://attacker.example.com" } } as any,
      (err: unknown, options: any) => {
        expect(err).toBeNull();
        expect(options.origin).toBeFalsy();
      },
    );
  });

  it("wildcard + development: request with no origin is allowed (same-origin)", () => {
    const delegate = buildCorsOptions("user", "*", "development") as any;
    delegate(
      { headers: {} } as any,
      (err: unknown, options: any) => {
        expect(err).toBeNull();
        // No origin header = same-origin request = allowed
        expect(options.origin === false || !options.origin).toBeFalsy();
      },
    );
  });
});

describe("buildCorsOptions — operator group", () => {
  it("wildcard + production: same-origin only (origin false)", () => {
    const opts = buildCorsOptions("operator", "*", "production") as any;
    expect(opts.origin).toBe(false);
  });

  it("explicit allowlist: credentials true", () => {
    const opts = buildCorsOptions("operator", "https://ops.example.com", "production") as any;
    expect(opts.credentials).toBe(true);
    expect(opts.origin).toContain("https://ops.example.com");
  });
});

// ── Safety invariant: wildcard + credentials never combined ──────────────────

describe("wildcard + credentials safety invariant", () => {
  const credentialed: CorsRouteGroup[] = ["user", "operator"];

  for (const group of credentialed) {
    it(`${group} group: wildcard production never produces origin:true + credentials:true`, () => {
      const opts = buildCorsOptions(group, "*", "production") as any;
      const isWildcard = opts.origin === true;
      const hasCredentials = opts.credentials === true;
      // The dangerous combination must never occur
      expect(isWildcard && hasCredentials).toBe(false);
    });
  }

  it("public group: wildcard is safe because credentials is always false", () => {
    const opts = buildCorsOptions("public", "*", "production") as any;
    expect(opts.origin).toBe(true);       // wildcard allowed
    expect(opts.credentials).toBeFalsy(); // but never with credentials
    expect(opts.exposedHeaders).toEqual(
      expect.arrayContaining(["Deprecation", "Sunset", "Link", "X-API-Version"]),
    );
  });
});

// ── Integration: public endpoint preflight ────────────────────────────────────

describe("CORS integration — public endpoint (/healthz)", () => {
  it("OPTIONS preflight from any origin returns 204 with ACAO header", async () => {
    const app = await freshApp("*");
    const res = await request(app)
      .options("/healthz")
      .set("Origin", "https://arbitrary-site.example.com")
      .set("Access-Control-Request-Method", "GET");
    // Health probe allows any origin
    expect([200, 204]).toContain(res.status);
    expect(res.headers["access-control-allow-origin"]).toBeTruthy();
  });

  it("preflight from explicit-allowlist origin returns ACAO header", async () => {
    const app = await freshApp("https://app.example.com");
    const res = await request(app)
      .options("/healthz")
      .set("Origin", "https://app.example.com")
      .set("Access-Control-Request-Method", "GET");
    expect([200, 204]).toContain(res.status);
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.com");
  });

  it("public endpoint response does not include Access-Control-Allow-Credentials: true", async () => {
    const app = await freshApp("*");
    const res = await request(app)
      .get("/healthz")
      .set("Origin", "https://any.example.com");
    // ACAC must be absent or 'false' — never 'true' on public routes
    const acac = res.headers["access-control-allow-credentials"];
    expect(acac === undefined || acac === "false").toBe(true);
  });
});

// ── Integration: user endpoint (wildcard production) ─────────────────────────

describe("CORS integration — user endpoint, wildcard production", () => {
  it("preflight from cross-origin is blocked (no ACAO header)", async () => {
    const app = await freshApp("*", "production");
    const res = await request(app)
      .options("/api/orders/wf_0x" + "0".repeat(64))
      .set("Origin", "https://attacker.example.com")
      .set("Access-Control-Request-Method", "GET");
    // With origin:false the cors middleware returns no ACAO header
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("credentialed preflight never returns ACAC: true for a wildcard prod config", async () => {
    const app = await freshApp("*", "production");
    const res = await request(app)
      .options("/api/orders/wf_0x" + "0".repeat(64))
      .set("Origin", "https://attacker.example.com")
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "Authorization");
    const acac = res.headers["access-control-allow-credentials"];
    expect(acac).not.toBe("true");
  });
});

// ── Integration: user endpoint (explicit allowlist) ───────────────────────────

describe("CORS integration — user endpoint, explicit allowlist", () => {
  it("preflight from allowed origin returns 200 with ACAO and ACAC: true", async () => {
    const app = await freshApp("https://app.example.com");
    const res = await request(app)
      .options("/api/orders/wf_0x" + "0".repeat(64))
      .set("Origin", "https://app.example.com")
      .set("Access-Control-Request-Method", "GET");
    expect([200, 204]).toContain(res.status);
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("preflight from disallowed origin returns no ACAO header", async () => {
    const app = await freshApp("https://app.example.com");
    const res = await request(app)
      .options("/api/orders/wf_0x" + "0".repeat(64))
      .set("Origin", "https://other.example.com")
      .set("Access-Control-Request-Method", "GET");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("preflight with no Origin header passes (no CORS headers, same-origin request)", async () => {
    const app = await freshApp("https://app.example.com");
    const res = await request(app)
      .options("/api/orders/wf_0x" + "0".repeat(64))
      .set("Access-Control-Request-Method", "GET");
    // No Origin → not a CORS request → no ACAO header added
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("actual GET request from allowed origin includes ACAO header", async () => {
    const app = await freshApp("https://app.example.com");
    const res = await request(app)
      .get("/api/orders/wf_0x" + "0".repeat(64))
      .set("Origin", "https://app.example.com");
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.com");
  });

  it("multi-origin allowlist: each listed origin is served its own ACAO", async () => {
    const app = await freshApp("https://app.example.com,https://admin.example.com");

    const r1 = await request(app)
      .get("/api/quotes/eth-xlm")
      .set("Origin", "https://app.example.com");
    expect(r1.headers["access-control-allow-origin"]).toBe("https://app.example.com");

    const r2 = await request(app)
      .get("/api/quotes/eth-xlm")
      .set("Origin", "https://admin.example.com");
    expect(r2.headers["access-control-allow-origin"]).toBe("https://admin.example.com");
  });
});

// ── Integration: operator endpoint ───────────────────────────────────────────

describe("CORS integration — operator endpoint (/api/export), explicit allowlist", () => {
  const originalKeys = process.env.COORDINATOR_OPERATOR_KEYS;

  it("preflight from allowed origin returns ACAO and ACAC: true", async () => {
    process.env.COORDINATOR_OPERATOR_KEYS = "cors-test-key";
    const app = await freshApp("https://ops.example.com");
    const res = await request(app)
      .options("/api/export/orders/test-id")
      .set("Origin", "https://ops.example.com")
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "Authorization");
    expect([200, 204]).toContain(res.status);
    expect(res.headers["access-control-allow-origin"]).toBe("https://ops.example.com");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    if (originalKeys === undefined) delete process.env.COORDINATOR_OPERATOR_KEYS;
    else process.env.COORDINATOR_OPERATOR_KEYS = originalKeys;
  });

  it("preflight from disallowed origin returns no ACAO header", async () => {
    const app = await freshApp("https://ops.example.com");
    const res = await request(app)
      .options("/api/export/orders/test-id")
      .set("Origin", "https://attacker.example.com")
      .set("Access-Control-Request-Method", "GET");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("wildcard production: operator preflight from any origin returns no ACAO", async () => {
    const app = await freshApp("*", "production");
    const res = await request(app)
      .options("/api/export/orders/test-id")
      .set("Origin", "https://attacker.example.com")
      .set("Access-Control-Request-Method", "GET");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

// ── Vary header ───────────────────────────────────────────────────────────────

describe("CORS Vary header", () => {
  it("response from allowlist config includes Vary: Origin header", async () => {
    const app = await freshApp("https://app.example.com");
    const res = await request(app)
      .get("/api/quotes/eth-xlm")
      .set("Origin", "https://app.example.com");
    expect(res.headers["vary"]).toContain("Origin");
  });
});
