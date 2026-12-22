/**
 * Origin validation tests (#1311).
 *
 * Verifies cross-browser mutation route origin policy:
 *  - Trusted origin allowed
 *  - Untrusted origin rejected (strict mode) / allowed with warn (lenient)
 *  - Missing Origin header always allowed (server-to-service)
 *  - Origin validation independent of authorization
 *  - Disabled when COORDINATOR_ALLOWED_ORIGINS unset
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import request from "supertest";
import express from "express";
import pino from "pino";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import { OrderService } from "../src/services/order-service.js";
import { SecretService } from "../src/services/secret-service.js";
import { QuoteService } from "../src/services/quote-service.js";
import { createApp, type AppDeps } from "../src/server/app.js";
import { originValidationMiddleware, loadAllowedOrigins, loadOriginStrictMode } from "../src/server/middleware/origin-validation.js";

const log = pino({ level: "silent" });

const VALID_HASHLOCK = "0x" + "ab".repeat(32);
const VALID_ETH_ADDR = "0x1111111111111111111111111111111111111111";
const VALID_STELLAR_ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";

const BASE_ANNOUNCE = {
  direction: "eth_to_xlm",
  hashlock: VALID_HASHLOCK,
  srcChain: "ethereum",
  srcAddress: VALID_ETH_ADDR,
  srcAsset: "native",
  srcAmount: "1000000000000000000",
  srcSafetyDeposit: "1000000000000000",
  dstChain: "stellar",
  dstAddress: VALID_STELLAR_ADDR,
  dstAsset: "native",
  dstAmount: "100000000",
};

async function freshApp(overrides: Partial<AppDeps> = {}, originOpts: { allowedOrigins: string[]; strict: boolean } = { allowedOrigins: [], strict: false }) {
  const dir = mkdtempSync(resolve(tmpdir(), "waffle-origin-test-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  const ordersRepo = new OrdersRepository(db);
  const orders = new OrderService(ordersRepo, log);
  const secrets = new SecretService(orders, log);
  const quotes = new QuoteService(log);

  const app = createApp({ log, corsOrigin: "*", orders, secrets, quotes, ...overrides });

  // Mount a standalone origin-validation test route on /test/origin
  const testRouter = express.Router();
  testRouter.use(express.json());
  testRouter.use(
    originValidationMiddleware({
      allowedOrigins: new Set(originOpts.allowedOrigins),
      strictMode: originOpts.strict,
      log,
    })
  );
  testRouter.post("/echo", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/test/origin", testRouter);

  return app;
}

describe("origin validation middleware (#1311)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), "waffle-origin-"));
  });

  afterEach(() => {
    // no-op: temp dirs cleaned by OS
  });

  it("allows requests with no Origin header (server-to-service)", async () => {
    const app = await freshApp({}, { allowedOrigins: ["https://app.waffle.finance"], strict: true });
    const res = await request(app)
      .post("/test/origin/echo")
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("allows trusted origin", async () => {
    const app = await freshApp({}, { allowedOrigins: ["https://app.waffle.finance"], strict: true });
    const res = await request(app)
      .post("/test/origin/echo")
      .set("Origin", "https://app.waffle.finance")
      .send({});
    expect(res.status).toBe(200);
  });

  it("rejects untrusted origin in strict mode", async () => {
    const app = await freshApp({}, { allowedOrigins: ["https://app.waffle.finance"], strict: true });
    const res = await request(app)
      .post("/test/origin/echo")
      .set("Origin", "https://evil.example.com")
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("forbidden");
  });

  it("allows untrusted origin in lenient mode (warn only)", async () => {
    const app = await freshApp({}, { allowedOrigins: ["https://app.waffle.finance"], strict: false });
    const res = await request(app)
      .post("/test/origin/echo")
      .set("Origin", "https://evil.example.com")
      .send({});
    expect(res.status).toBe(200);
  });

  it("disables validation when no allowed origins configured", async () => {
    const app = await freshApp({}, { allowedOrigins: [], strict: true });
    const res = await request(app)
      .post("/test/origin/echo")
      .set("Origin", "https://anything.example.com")
      .send({});
    expect(res.status).toBe(200);
  });

  it("origin validation is applied to /api/orders/announce (browser-only mutation)", async () => {
    const app = await freshApp({}, { allowedOrigins: ["https://app.waffle.finance"], strict: true });

    // No Origin — allowed (server-to-service)
    const res1 = await request(app)
      .post("/api/orders/announce")
      .send(BASE_ANNOUNCE);
    expect(res1.status).toBe(201);

    // Trusted Origin — allowed
    const res2 = await request(app)
      .post("/api/orders/announce")
      .set("Origin", "https://app.waffle.finance")
      .send({ ...BASE_ANNOUNCE, hashlock: "0x" + "cd".repeat(32) });
    expect(res2.status).toBe(201);

    // Untrusted Origin — rejected
    const res3 = await request(app)
      .post("/api/orders/announce")
      .set("Origin", "https://evil.example.com")
      .send({ ...BASE_ANNOUNCE, hashlock: "0x" + "ef".repeat(32) });
    expect(res3.status).toBe(403);
  });

  it("origin validation is applied to /api/secrets/reveal (browser-only mutation)", async () => {
    const app = await freshApp({}, { allowedOrigins: ["https://app.waffle.finance"], strict: true });

    // Untrusted Origin — rejected
    const res = await request(app)
      .post("/api/secrets/reveal")
      .set("Origin", "https://evil.example.com")
      .send({ publicId: "test-1", preimage: "0x" + "11".repeat(32), txHash: "0x" + "22".repeat(32) });
    expect(res.status).toBe(403);
  });
});

describe("origin config loaders", () => {
  it("loadAllowedOrigins returns empty set when unset", () => {
    const orig = process.env.COORDINATOR_ALLOWED_ORIGINS;
    delete process.env.COORDINATOR_ALLOWED_ORIGINS;
    try {
      const origins = loadAllowedOrigins();
      expect(origins.size).toBe(0);
    } finally {
      if (orig !== undefined) process.env.COORDINATOR_ALLOWED_ORIGINS = orig;
    }
  });

  it("loadAllowedOrigins parses comma-separated list", () => {
    process.env.COORDINATOR_ALLOWED_ORIGINS = "https://a.com, https://b.com";
    try {
      const origins = loadAllowedOrigins();
      expect(origins.size).toBe(2);
      expect(origins.has("https://a.com")).toBe(true);
      expect(origins.has("https://b.com")).toBe(true);
    } finally {
      delete process.env.COORDINATOR_ALLOWED_ORIGINS;
    }
  });

  it("loadOriginStrictMode defaults false", () => {
    const orig = process.env.COORDINATOR_ORIGIN_STRICT_MODE;
    delete process.env.COORDINATOR_ORIGIN_STRICT_MODE;
    try {
      expect(loadOriginStrictMode()).toBe(false);
    } finally {
      if (orig !== undefined) process.env.COORDINATOR_ORIGIN_STRICT_MODE = orig;
    }
  });

  it("loadOriginStrictMode returns true when set", () => {
    process.env.COORDINATOR_ORIGIN_STRICT_MODE = "true";
    try {
      expect(loadOriginStrictMode()).toBe(true);
    } finally {
      delete process.env.COORDINATOR_ORIGIN_STRICT_MODE;
    }
  });
});
