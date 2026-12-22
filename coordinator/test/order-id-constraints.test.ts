/**
 * @file test/order-id-constraints.test.ts
 *
 * Tests for schema-level constraints on canonical order IDs (#1264).
 *
 * Canonical order ID format:    wf_0x<64 lowercase hex chars>
 * Canonical hashlock format:    0x<64 hex chars> (case-insensitive)
 *
 * These constraints are enforced by the database schema (schema.sql for fresh
 * SQLite databases; 015_order_id_constraints_postgres.sql for Postgres) and
 * additionally by the repository layer in orders-repo.ts.
 */

import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository, type AnnounceOrderInput } from "../src/persistence/orders-repo.js";
import { CURRENT_SCHEMA_VERSION, validateMigrationRegistry } from "../src/persistence/db.js";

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

async function freshRepo() {
  const dir = mkdtempSync(resolve(tmpdir(), "wf-order-ids-test-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  return { db, repo: new OrdersRepository(db) };
}

// ── Schema constraint: public_id ────────────────────────────────────────────

describe("orders.public_id canonical constraint (schema.sql)", () => {
  it("rejects a public_id with the wrong prefix on fresh databases", async () => {
    const { db } = await freshRepo();
    const now = Math.floor(Date.now() / 1000);
    // Insert an order with a malformed public_id directly to bypass the repo.
    let err: Error | null = null;
    try {
      db.prepare(`
        INSERT INTO orders (public_id, direction, status, hashlock, src_chain, src_address, src_asset, src_amount, src_safety_deposit, dst_chain, dst_address, dst_asset, dst_amount)
        VALUES ('bad_id_0x...', 'eth_to_xlm', 'announced', '0x${'a'.repeat(64)}', 'ethereum', '${VALID_ETH_ADDR}', 'native', '1', '1', 'stellar', '${VALID_STELLAR_ADDR}', 'native', '1')
      `).run();
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/CHECK constraint failed/i);
  });

  it("accepts a well-formed public_id", async () => {
    const { db } = await freshRepo();
    const now = Math.floor(Date.now() / 1000);
    // Well-formed public_id should insert successfully.
    db.prepare(`
      INSERT INTO orders (public_id, direction, status, hashlock, src_chain, src_address, src_asset, src_amount, src_safety_deposit, dst_chain, dst_address, dst_asset, dst_amount)
      VALUES ('wf_0x${'c'.repeat(64)}', 'eth_to_xlm', 'announced', '0x${'d'.repeat(64)}', 'ethereum', '${VALID_ETH_ADDR}', 'native', '1', '1', 'stellar', '${VALID_STELLAR_ADDR}', 'native', '1')
    `).run();
    const row = db.prepare("SELECT public_id FROM orders WHERE public_id = 'wf_0x${'c'.repeat(64)}'").get();
    expect(row).not.toBeUndefined();
  });
});

// ── Schema constraint: hashlock ─────────────────────────────────────────────

describe("orders.hashlock canonical constraint (schema.sql)", () => {
  it("rejects a hashlock with the wrong prefix", async () => {
    const { db } = await freshRepo();
    let err: Error | null = null;
    try {
      db.prepare(`
        INSERT INTO orders (public_id, direction, status, hashlock, src_chain, src_address, src_asset, src_amount, src_safety_deposit, dst_chain, dst_address, dst_asset, dst_amount)
        VALUES ('wf_0x${'a'.repeat(64)}', 'eth_to_xlm', 'announced', 'hashlock_no_0x', 'ethereum', '${VALID_ETH_ADDR}', 'native', '1', '1', 'stellar', '${VALID_STELLAR_ADDR}', 'native', '1')
      `).run();
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/CHECK constraint failed/i);
  });

  it("rejects a hashlock with the wrong length", async () => {
    const { db } = await freshRepo();
    let err: Error | null = null;
    try {
      db.prepare(`
        INSERT INTO orders (public_id, direction, status, hashlock, src_chain, src_address, src_asset, src_amount, src_safety_deposit, dst_chain, dst_address, dst_asset, dst_amount)
        VALUES ('wf_0x${'a'.repeat(64)}', 'eth_to_xlm', 'announced', '0x${'a'.repeat(63)}', 'ethereum', '${VALID_ETH_ADDR}', 'native', '1', '1', 'stellar', '${VALID_STELLAR_ADDR}', 'native', '1')
      `).run();
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/CHECK constraint failed/i);
  });
});

// ── Repository-layer validation ────────────────────────────────────────────

describe("OrdersRepository.announce validates hashlock format", () => {
  it("rejects a hashlock without the 0x prefix", async () => {
    const { repo } = await freshRepo();
    let err: Error | null = null;
    try {
      await repo.announce({ ...BASE_ORDER, hashlock: "abc".repeat(32) });
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/hashlock must be/i);
  });

  it("rejects a hashlock with wrong length", async () => {
    const { repo } = await freshRepo();
    let err: Error | null = null;
    try {
      await repo.announce({ ...BASE_ORDER, hashlock: "0x" + "a".repeat(63) });
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/hashlock must be/i);
  });
});

// ── Migration registry consistency ─────────────────────────────────────────

describe("migration registry", () => {
  it("registers 015_order_id_constraints in both dialect lists", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("015_order_id_constraints.sql");
    // validateMigrationRegistry verifies the registry is internally consistent
    // and matches the files on disk (no drift).
    const report = validateMigrationRegistry();
    expect(report.unregisteredFilesOnDisk).toEqual([]);
    expect(report.registeredFilesMissingOnDisk).toEqual([]);
    expect(report.versionAligned).toBe(true);
  });
});
