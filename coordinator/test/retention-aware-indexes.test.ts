/**
 * @file test/retention-aware-indexes.test.ts
 *
 * Tests for retention-aware indexes (#1266).  Verifies that the archival and
 * stale-cleanup queries are index-backed by confirming the indexes exist on
 * a fresh database and that the queries they support return correct results.
 */

import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository, type AnnounceOrderInput } from "../src/persistence/orders-repo.js";
import { ArchivalPolicy } from "../src/archival/archival-policy.js";
import pino from "pino";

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

const nullLog = pino({ level: "silent" });

async function freshRepo() {
  const dir = mkdtempSync(resolve(tmpdir(), "wf-retention-index-test-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  return new OrdersRepository(db);
}

async function backdateOrder(repo: OrdersRepository, publicId: string, ageSeconds: number) {
  const cutoff = Math.floor(Date.now() / 1000) - ageSeconds;
  const db = (repo as any).db;
  db.prepare("UPDATE orders SET created_at = ? WHERE public_id = ?").run(cutoff - 1, publicId);
}

async function listIndexes(db: any): Promise<string[]> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'orders'").all();
  return rows.map((r: any) => r.name);
}

// ── Index existence ──────────────────────────────────────────────────────────

describe("retention-aware indexes exist", () => {
  it("creates idx_orders_stale_cleanup on fresh databases", async () => {
    const repo = await freshRepo();
    const indexes = await listIndexes((repo as any).db);
    expect(indexes).toContain("idx_orders_stale_cleanup");
  });

  it("creates idx_orders_archived on fresh databases", async () => {
    const repo = await freshRepo();
    const indexes = await listIndexes((repo as any).db);
    expect(indexes).toContain("idx_orders_archived");
  });

  it("creates idx_orders_non_terminal_active on fresh databases", async () => {
    const repo = await freshRepo();
    const indexes = await listIndexes((repo as any).db);
    expect(indexes).toContain("idx_orders_non_terminal_active");
  });
});

// ── findStaleAnnounced uses stale_cleanup index ──────────────────────────────

describe("findStaleAnnounced with stale_cleanup index", () => {
  it("finds announced orders older than the retention window with no src lock", async () => {
    const repo = await freshRepo();

    const oldOrder = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "d1".repeat(32) });
    await backdateOrder(repo, oldOrder.publicId, 31 * 24 * 60 * 60);

    const freshOrder = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "d2".repeat(32) });

    const stale = await repo.findStaleAnnounced(30 * 24 * 60 * 60);
    const publicIds = stale.map((o) => o.publicId);
    expect(publicIds).toContain(oldOrder.publicId);
    expect(publicIds).not.toContain(freshOrder.publicId);
  });

  it("does not return orders that already have a src lock", async () => {
    const repo = await freshRepo();

    const locked = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "d3".repeat(32) });
    await backdateOrder(repo, locked.publicId, 31 * 24 * 60 * 60);
    await repo.recordSrcLock({
      publicId: locked.publicId,
      orderId: "src-3",
      txHash: "0xtx3",
      blockNumber: 100,
      timelock: 9999999,
    });

    const stale = await repo.findStaleAnnounced(30 * 24 * 60 * 60);
    expect(stale.map((o) => o.publicId)).not.toContain(locked.publicId);
  });
});

// ── archived orders index ────────────────────────────────────────────────────

describe("archived orders are indexable", () => {
  it("archived_at IS NULL filter is supported by idx_orders_archived", async () => {
    const repo = await freshRepo();

    const order = await repo.announce(BASE_ORDER);
    await repo.archiveOrder(order.publicId);

    const indexes = await listIndexes((repo as any).db);
    expect(indexes).toContain("idx_orders_archived");

    // The archived order is still findable
    const found = await repo.findByPublicId(order.publicId);
    expect(found!.archivedAt).not.toBeNull();
  });
});

// ── Archival policy end-to-end ───────────────────────────────────────────────

describe("ArchivalPolicy with retention indexes", () => {
  it("archives stale orders via findStaleAnnounced", async () => {
    const repo = await freshRepo();
    const policy = new ArchivalPolicy(repo, nullLog, 30);

    const order = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "d4".repeat(32) });
    await backdateOrder(repo, order.publicId, 31 * 24 * 60 * 60);

    const result = await policy.runArchival();
    expect(result.archivedCount).toBe(1);

    const updated = await repo.findByPublicId(order.publicId);
    expect(updated!.archivedAt).not.toBeNull();
    expect(updated!.status).toBe("announced");
  });

  it("is idempotent — running twice does not double-archive", async () => {
    const repo = await freshRepo();
    const policy = new ArchivalPolicy(repo, nullLog, 30);

    const order = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "d5".repeat(32) });
    await backdateOrder(repo, order.publicId, 31 * 24 * 60 * 60);

    await policy.runArchival();
    const result2 = await policy.runArchival();
    expect(result2.archivedCount).toBe(0);
  });
});

// ── Non-terminal active index ────────────────────────────────────────────────

describe("non-terminal active orders index", () => {
  it("findNonTerminalSample excludes archived orders", async () => {
    const repo = await freshRepo();

    const active = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "d6".repeat(32) });
    const archived = await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "d7".repeat(32) });
    await repo.archiveOrder(archived.publicId);

    const indexes = await listIndexes((repo as any).db);
    expect(indexes).toContain("idx_orders_non_terminal_active");

    const sample = await repo["findNonTerminalSample"](10);
    expect(sample.map((o) => o.publicId)).toContain(active.publicId);
    expect(sample.map((o) => o.publicId)).not.toContain(archived.publicId);
  });
});
