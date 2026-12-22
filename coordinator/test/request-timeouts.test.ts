import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http, { type Server } from "node:http";
import request from "supertest";
import {
  DEFAULT_REQUEST_TIMEOUTS,
  HTTP_SERVER_TIMEOUTS,
  REQUEST_ABORT_SIGNAL,
  closeHttpServer,
  configureHttpServerTimeouts,
  loadRequestTimeouts,
  requestTimeoutMiddleware,
} from "../src/server/middleware/request-timeout.js";

const originalReadTimeout = process.env.COORDINATOR_READ_TIMEOUT_MS;
const originalMutationTimeout = process.env.COORDINATOR_MUTATION_TIMEOUT_MS;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalReadTimeout === undefined) delete process.env.COORDINATOR_READ_TIMEOUT_MS;
  else process.env.COORDINATOR_READ_TIMEOUT_MS = originalReadTimeout;
  if (originalMutationTimeout === undefined) delete process.env.COORDINATOR_MUTATION_TIMEOUT_MS;
  else process.env.COORDINATOR_MUTATION_TIMEOUT_MS = originalMutationTimeout;
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected an internet socket address"));
        return;
      }
      resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe("coordinator request timeout budgets", () => {
  it("uses finite defaults and rejects values above configured bounds", () => {
    expect(loadRequestTimeouts({} as NodeJS.ProcessEnv)).toEqual(DEFAULT_REQUEST_TIMEOUTS);
    expect(
      loadRequestTimeouts({
        COORDINATOR_READ_TIMEOUT_MS: "12000",
        COORDINATOR_MUTATION_TIMEOUT_MS: "18000",
      } as NodeJS.ProcessEnv),
    ).toEqual({ readTimeoutMs: 12_000, mutationTimeoutMs: 18_000 });
    expect(() =>
      loadRequestTimeouts({
        COORDINATOR_MUTATION_TIMEOUT_MS: "20001",
      } as NodeJS.ProcessEnv),
    ).toThrow(/COORDINATOR_MUTATION_TIMEOUT_MS/);
    expect(() =>
      requestTimeoutMiddleware({ readTimeoutMs: 15_001, mutationTimeoutMs: 20_000 }),
    ).toThrow(/Request timeout budgets/);
  });

  it("configures finite Node HTTP receive, header, keep-alive, and idle deadlines", async () => {
    const server = http.createServer();
    configureHttpServerTimeouts(server, () => {});

    expect(server.headersTimeout).toBe(HTTP_SERVER_TIMEOUTS.headersTimeoutMs);
    expect(server.requestTimeout).toBe(HTTP_SERVER_TIMEOUTS.requestTimeoutMs);
    expect(server.keepAliveTimeout).toBe(HTTP_SERVER_TIMEOUTS.keepAliveTimeoutMs);
    expect(server.timeout).toBe(HTTP_SERVER_TIMEOUTS.socketIdleTimeoutMs);
  });

  it("returns an explicit retryable timeout for a slow read", async () => {
    const app = express();
    app.use(requestTimeoutMiddleware({ readTimeoutMs: 20, mutationTimeoutMs: 40 }));
    app.get("/slow-read", (_req, res) => {
      setTimeout(() => {
        const signal = res.locals[REQUEST_ABORT_SIGNAL] as AbortSignal;
        if (!signal.aborted) res.json({ ok: true });
      }, 60);
    });

    const response = await request(app).get("/slow-read").expect(504);

    expect(response.body).toMatchObject({
      error: "request_timeout",
      retryable: true,
    });
  });

  it("marks a timed-out mutation outcome unknown even if it later commits", async () => {
    const app = express();
    let committed = false;
    app.use(requestTimeoutMiddleware({ readTimeoutMs: 40, mutationTimeoutMs: 20 }));
    app.post("/slow-mutation", (_req, res) => {
      setTimeout(() => {
        committed = true;
        const signal = res.locals[REQUEST_ABORT_SIGNAL] as AbortSignal;
        if (!signal.aborted) res.json({ ok: true });
      }, 60);
    });

    const response = await request(app).post("/slow-mutation").expect(504);
    await sleep(60);

    expect(response.body).toMatchObject({
      error: "mutation_outcome_unknown",
      retryable: false,
      outcome: "unknown",
    });
    expect(committed).toBe(true);
  });

  it("aborts the request signal when a client disconnects", async () => {
    const app = express();
    let signal: AbortSignal | undefined;
    let requestStarted!: () => void;
    let requestAborted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    const aborted = new Promise<void>((resolve) => {
      requestAborted = resolve;
    });

    app.use(requestTimeoutMiddleware({ readTimeoutMs: 5_000, mutationTimeoutMs: 5_000 }));
    app.get("/disconnect", (_req, res) => {
      signal = res.locals[REQUEST_ABORT_SIGNAL] as AbortSignal;
      signal.addEventListener("abort", requestAborted, { once: true });
      requestStarted();
    });

    const server = http.createServer(app);
    const port = await listen(server);
    const outgoing = http.get({ host: "127.0.0.1", port, path: "/disconnect" });
    outgoing.on("error", () => {});

    try {
      await started;
      outgoing.destroy();
      await aborted;
      expect(signal?.aborted).toBe(true);
    } finally {
      await close(server);
    }
  });

  it("drains an in-flight request through its deadline during shutdown", async () => {
    const app = express();
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    app.use(requestTimeoutMiddleware({ readTimeoutMs: 30, mutationTimeoutMs: 30 }));
    app.get("/slow-shutdown", (_req, res) => {
      requestStarted();
      setTimeout(() => {
        const signal = res.locals[REQUEST_ABORT_SIGNAL] as AbortSignal;
        if (!signal.aborted) res.json({ ok: true });
      }, 80);
    });

    const server = http.createServer(app);
    const port = await listen(server);
    const responsePromise = new Promise<http.IncomingMessage>((resolve, reject) => {
      const outgoing = http.get(
        { host: "127.0.0.1", port, path: "/slow-shutdown" },
        resolve,
      );
      outgoing.once("error", reject);
    });

    await started;
    let forced = false;
    const closePromise = closeHttpServer(server, 200, () => {
      forced = true;
    });
    const response = await responsePromise;
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(Buffer.from(chunk));
    await closePromise;

    expect(response.statusCode).toBe(504);
    expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
      error: "request_timeout",
    });
    expect(forced).toBe(false);
  });

  it("closes remaining connections after the shutdown grace period", async () => {
    const app = express();
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    app.get("/never-finishes", () => requestStarted());
    const server = http.createServer(app);
    const port = await listen(server);
    const disconnected = new Promise<void>((resolve) => {
      const outgoing = http.get({ host: "127.0.0.1", port, path: "/never-finishes" });
      outgoing.once("error", () => resolve());
      outgoing.once("close", () => resolve());
    });
    await started;

    let forced = false;
    await closeHttpServer(server, 30, () => {
      forced = true;
    });
    await disconnected;

    expect(forced).toBe(true);
  });
});
