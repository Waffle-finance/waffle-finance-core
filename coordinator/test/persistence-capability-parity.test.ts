/**
 * @file test/persistence-capability-parity.test.ts
 *
 * Parity tests between the raw-SQL `OrdersRepository` (orders-repo.ts) and the
 * Kysely-native `KyselyOrdersRepository` (orders-repo-kysely.ts).  Both
 * implement the same public API against the same schema; every behavioural
 * test runs against both implementations to confirm they are interchangeable.
 */

import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDatabase } from "../src/persistence/db.js";
import {
  OrdersRepository,
  type AnnounceOrderInput,
  type OrderRow,
  type OrderStatus,
} from "../src/persistence/orders-repo.js";
import { KyselyOrdersRepository } from "../src/persistence/orders-repo-kysely.js";
import { detectCapabilities } from "../src/persistence/transaction-contract.js";

// ── Shared fixtures ───────────────────────────────────────────────────────────

const VALID_ETH_ADDR = "0x2222222222222222222222222222222222222222";
const VALID_STELLAR_ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";

const BASE_ORDER: AnnounceOrderInput = {
  direction: "eth_to_xlm",
  hashlock: "0x" + "b".repeat(64),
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

const SRC_LOCK = {
  orderId: "src-1",
  txHash: "0xsrc",
  blockNumber: 10,
  timelock: 1000,
};

const DST_LOCK = {
  orderId: "dst-1",
  txHash: "0xdst",
  blockNumber: 20,
  timelock: 2000,
  resolver: VALID_ETH_ADDR,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

async function freshRawRepo() {
  const dir = mkdtempSync(resolve(tmpdir(), "wf-parity-raw-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  return { db, repo: new OrdersRepository(db) };
}

async function freshKyselyRepo() {
  const dir = mkdtempSync(resolve(tmpdir(), "wf-parity-kysely-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  const { createKyselyDb } = await import("../src/persistence/kysely-db.js");
  const kysely = await createKyselyDb(`file:${dir}/test.db`);
  return { db, repo: new KyselyOrdersRepository(kysely) };
}

/** Run `fn` against both repository implementations and assert identical results. */
async function parity<R>(fn: (repo: { announce: (input: AnnounceOrderInput) => Promise<OrderRow>; findByPublicId: (id: string) => Promise<OrderRow | null> }) => Promise<R>): Promise<void> {
  const raw = await freshRawRepo();
  const kysely = await freshKyselyRepo();
  try {
    const [rawResult, kyselyResult] = await Promise.all([
      fn(raw.repo),
      fn(kysely.repo),
    ]);
    expect(rawResult).toEqual(kyselyResult);
  } finally {
    await new Promise<void>((res) => {
      const sqliteDb = raw.db as any;
      if (typeof sqliteDb.close === "function") sqliteDb.close();
      res();
    });
  }
}

const TERMINAL_STATUSES: OrderStatus[] = ["completed", "refunded", "failed"];

// ── Capability detection ─────────────────────────────────────────────────────

describe("PersistenceCapabilities", () => {
  it("detects SQLite backend capabilities", async () => {
    const { db } = await freshRawRepo();
    const caps = detectCapabilities(db);
    expect(caps.backend).toBe("sqlite");
    expect(caps.supportsNativeTransactions).toBe(false);
    expect(caps.supportsSyncExec).toBe(true);
    expect(caps.supportsConcurrentWrites).toBe(true);
  });
});

// ── announce ─────────────────────────────────────────────────────────────────

describe("parity: announce", () => {
  it("derives the same public id from a canonical hashlock", async () => {
    await parity(async (repo) => {
      const order = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "A".repeat(64) });
      expect(order.publicId).toBe(`wf_0x${"a".repeat(64)}`);
      return order.publicId;
    });
  });

  it("returns a full order row with expected fields", async () => {
    await parity(async (repo) => {
      const order = await repo.announce(BASE_ORDER);
      expect(order.direction).toBe("eth_to_xlm");
      expect(order.status).toBe("announced");
      expect(order.hashlock).toBe(BASE_ORDER.hashlock);
      expect(order.publicId).toMatch(/^wf_0x[0-9a-f]{64}$/);
      return order;
    });
  });
});

// ── findByPublicId ───────────────────────────────────────────────────────────

describe("parity: findByPublicId", () => {
  it("returns null for a missing order", async () => {
    await parity(async (repo) => {
      const found = await repo.findByPublicId("wf_0x" + "0".repeat(64));
      expect(found).toBeNull();
      return found;
    });
  });

  it("returns the announced order by public id", async () => {
    await parity(async (repo) => {
      const announced = await repo.announce(BASE_ORDER);
      const found = await repo.findByPublicId(announced.publicId);
      expect(found).not.toBeNull();
      expect(found!.publicId).toBe(announced.publicId);
      expect(found!.status).toBe("announced");
      return found;
    });
  });
});

// ── recordSrcLock ────────────────────────────────────────────────────────────

describe("parity: recordSrcLock", () => {
  it("transitions announced -> src_locked and records lock fields", async () => {
    await parity(async (repo) => {
      const order = await repo.announce(BASE_ORDER);
      await repo.recordSrcLock({ publicId: order.publicId, ...SRC_LOCK });
      const updated = await repo.findByPublicId(order.publicId);
      expect(updated!.status).toBe("src_locked");
      expect(updated!.srcOrderId).toBe(SRC_LOCK.orderId);
      expect(updated!.srcLockTx).toBe(SRC_LOCK.txHash);
      expect(updated!.srcLockBlock).toBe(SRC_LOCK.blockNumber);
      expect(updated!.srcTimelock).toBe(SRC_LOCK.timelock);
      return updated;
    });
  });
});

// ── recordDstLock ────────────────────────────────────────────────────────────

describe("parity: recordDstLock", () => {
  it("transitions src_locked -> dst_locked and records lock fields", async () => {
    await parity(async (repo) => {
      const order = await repo.announce(BASE_ORDER);
      await repo.recordSrcLock({ publicId: order.publicId, ...SRC_LOCK });
      await repo.recordDstLock({ publicId: order.publicId, ...DST_LOCK });
      const updated = await repo.findByPublicId(order.publicId);
      expect(updated!.status).toBe("dst_locked");
      expect(updated!.dstOrderId).toBe(DST_LOCK.orderId);
      expect(updated!.dstLockTx).toBe(DST_LOCK.txHash);
      expect(updated!.resolverAddress).toBe(DST_LOCK.resolver);
      return updated;
    });
  });
});

// ── recordSecretRevealed ─────────────────────────────────────────────────────

describe("parity: recordSecretRevealed", () => {
  it("transitions to secret_revealed and records preimage", async () => {
    await parity(async (repo) => {
      const order = await repo.announce(BASE_ORDER);
      await repo.recordSrcLock({ publicId: order.publicId, ...SRC_LOCK });
      await repo.recordSecretRevealed({
        publicId: order.publicId,
        preimage: "0x" + "dead".repeat(16),
        txHash: "0xsecret",
      });
      const updated = await repo.findByPublicId(order.publicId);
      expect(updated!.status).toBe("secret_revealed");
      expect(updated!.preimage).toBe("0x" + "dead".repeat(16));
      return updated;
    });
  });
});

// ── setStatus ────────────────────────────────────────────────────────────────

describe("parity: setStatus", () => {
  it("updates status and records a transition event", async () => {
    await parity(async (repo) => {
      const order = await repo.announce(BASE_ORDER);
      await repo.setStatus(order.publicId, "src_locked");
      const updated = await repo.findByPublicId(order.publicId);
      expect(updated!.status).toBe("src_locked");
      return updated;
    });
  });

  it("returns NOT_FOUND for a missing order", async () => {
    await parity(async (repo) => {
      let err: Error | null = null;
      try {
        await repo.setStatus("wf_0x" + "0".repeat(64), "src_locked");
      } catch (e) {
        err = e as Error;
      }
      expect(err).not.toBeNull();
      expect((err as any).code).toBe("NOT_FOUND");
      return err;
    });
  });
});

// ── rollbackSrcLock / rollbackDstLock ────────────────────────────────────────

describe("parity: rollbackSrcLock", () => {
  it("rolls src_locked back to announced", async () => {
    await parity(async (repo) => {
      const order = await repo.announce(BASE_ORDER);
      await repo.recordSrcLock({ publicId: order.publicId, ...SRC_LOCK });
      await repo.rollbackSrcLock(order.publicId);
      const updated = await repo.findByPublicId(order.publicId);
      expect(updated!.status).toBe("announced");
      expect(updated!.srcOrderId).toBeNull();
      return updated;
    });
  });
});
