import { describe, expect, it } from "vitest";
import {
  RpcConcurrencyLimiter,
  RpcQueueCancelledError,
  RpcQueueExpiredError,
  RpcQueueFullError,
} from "../src/rpc-concurrency.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("RpcConcurrencyLimiter", () => {
  it("bounds each chain independently and separates reads from writes", async () => {
    const limiter = new RpcConcurrencyLimiter({ readLimit: 1, writeLimit: 1 });
    const ethGate = deferred();
    let ethStarted = 0;
    const firstEth = limiter.run("ethereum", "read", async () => {
      ethStarted++;
      await ethGate.promise;
    });
    const queuedEth = limiter.run("ethereum", "read", async () => {
      ethStarted++;
    });
    const otherChain = limiter.run("soroban", "read", async () => "ok");
    const write = limiter.run("ethereum", "write", async () => "written");

    expect(await otherChain).toBe("ok");
    expect(await write).toBe("written");
    expect(ethStarted).toBe(1);
    ethGate.resolve();
    await Promise.all([firstEth, queuedEth]);
    expect(ethStarted).toBe(2);
  });

  it("cancels queued work without consuming the next slot", async () => {
    const limiter = new RpcConcurrencyLimiter({ readLimit: 1 });
    const gate = deferred();
    const first = limiter.run("ethereum", "read", () => gate.promise);
    const controller = new AbortController();
    const cancelled = limiter.run("ethereum", "read", async () => "cancelled", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(cancelled).rejects.toBeInstanceOf(RpcQueueCancelledError);
    expect(limiter.load("ethereum", "read")).toEqual({ active: 1, queued: 0 });

    gate.resolve();
    await first;
    expect(await limiter.run("ethereum", "read", async () => "next")).toBe("next");
  });

  it("expires queued work and rejects excess queue depth explicitly", async () => {
    const limiter = new RpcConcurrencyLimiter({
      readLimit: 1,
      queueLimit: 1,
      queueTimeoutMs: 15,
    });
    const gate = deferred();
    const first = limiter.run("ethereum", "read", () => gate.promise);
    const expired = limiter.run("ethereum", "read", async () => "expired");
    await expect(
      limiter.run("ethereum", "read", async () => "full")
    ).rejects.toBeInstanceOf(RpcQueueFullError);
    await expect(expired).rejects.toBeInstanceOf(RpcQueueExpiredError);
    expect(limiter.load("ethereum", "read")).toEqual({ active: 1, queued: 0 });
    gate.resolve();
    await first;
  });

  it("prioritizes safety-critical queued writes over ordinary writes", async () => {
    const limiter = new RpcConcurrencyLimiter({ writeLimit: 1 });
    const gate = deferred();
    const order: string[] = [];
    const first = limiter.run("ethereum", "write", async () => {
      await gate.promise;
      order.push("first");
    });
    const ordinary = limiter.run("ethereum", "write", async () => {
      order.push("ordinary");
    });
    const refund = limiter.run(
      "ethereum",
      "write",
      async () => {
        order.push("refund");
      },
      { priority: true }
    );
    gate.resolve();
    await Promise.all([first, ordinary, refund]);
    expect(order).toEqual(["first", "refund", "ordinary"]);
  });
});
