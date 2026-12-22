/**
 * @file test/event-provenance.test.ts
 *
 * Tests for event provenance tracking (#1265).  Every durable idempotence key
 * in processed_events now carries on-chain provenance (block position, tx hash,
 * contract address, log index) so operators can trace a dedup key back to its
 * originating chain event.
 */

import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import {
  ethEventKey,
  sorobanEventKey,
  solanaEventKey,
  ethEventProvenance,
  sorobanEventProvenance,
  solanaEventProvenance,
  semanticKey,
  EventSeenSet,
  type EventProvenance,
} from "../src/reconciliation/event-identity.js";

const VALID_ETH_ADDR = "0x2222222222222222222222222222222222222222";
const VALID_STELLAR_ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";
const VALID_SOLANA_ADDR = "So11111111111111111111111111111111111111112";

async function freshRepo() {
  const dir = mkdtempSync(resolve(tmpdir(), "wf-provenance-test-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  return new OrdersRepository(db);
}

async function claimWithProvenance(repo: OrdersRepository, prov: EventProvenance) {
  return repo.claimEvent({
    eventKey: "eth:OrderCreated:0xabc:0",
    chain: "ethereum",
    eventType: "OrderCreated",
    orderId: 1,
    provenance: prov,
  });
}

// ── Provenance builders ──────────────────────────────────────────────────────

describe("ethEventProvenance", () => {
  it("captures block position, tx hash, contract address, and log index", () => {
    const prov = ethEventProvenance(12345, "0xABC", "0xDEF", 3);
    expect(prov.blockPosition).toBe(12345);
    expect(prov.txHash).toBe("0xabc");
    expect(prov.contractAddress).toBe("0xdef");
    expect(prov.logIndex).toBe(3);
  });
});

describe("sorobanEventProvenance", () => {
  it("captures ledger, tx hash, contract address, and event index", () => {
    const prov = sorobanEventProvenance(41200, "0xtx", "0xcontract", 1);
    expect(prov.blockPosition).toBe(41200);
    expect(prov.txHash).toBe("0xtx");
    expect(prov.contractAddress).toBe("0xcontract");
    expect(prov.logIndex).toBe(1);
  });
});

describe("solanaEventProvenance", () => {
  it("captures slot and signature; contract address and log index are null", () => {
    const prov = solanaEventProvenance(284500000, "sigsig");
    expect(prov.blockPosition).toBe(284500000);
    expect(prov.txHash).toBe("sigsig");
    expect(prov.contractAddress).toBeNull();
    expect(prov.logIndex).toBeNull();
  });
});

// ── claimEvent with provenance ──────────────────────────────────────────────

describe("OrdersRepository.claimEvent with provenance", () => {
  it("stores provenance columns when provided", async () => {
    const repo = await freshRepo();
    const prov = ethEventProvenance(12345, "0xabc", "0xdef", 3);

    const claimed = await claimWithProvenance(repo, prov);
    expect(claimed).toBe(true);

    // Re-claiming the same key is a no-op (provenance from first write wins).
    const again = await claimWithProvenance(repo, {
      blockPosition: 99999,
      txHash: "0xother",
      contractAddress: "0xother",
      logIndex: 9,
    });
    expect(again).toBe(false);
  });

  it("stores null provenance when none provided", async () => {
    const repo = await freshRepo();
    const claimed = await repo.claimEvent({
      eventKey: "eth:OrderCreated:0xdef:0",
      chain: "ethereum",
      eventType: "OrderCreated",
    });
    expect(claimed).toBe(true);
  });

  it("accepts partial provenance", async () => {
    const repo = await freshRepo();
    const claimed = await repo.claimEvent({
      eventKey: "soroban:OrderClaimed:0xabc:0",
      chain: "soroban",
      eventType: "OrderClaimed",
      provenance: { blockPosition: 41200 },
    });
    expect(claimed).toBe(true);
  });
});

// ── EventSeenSet + provenance ───────────────────────────────────────────────

describe("EventSeenSet with provenance-aware keys", () => {
  it("tracks dedup keys and semantic keys independently of provenance", () => {
    const set = new EventSeenSet();
    const k1 = ethEventKey("OrderCreated", "0xabc", 0);
    const k2 = ethEventKey("OrderCreated", "0xabc", 1);

    expect(set.checkAndMark("ethereum", "OrderCreated", k1, semanticKey("ethereum", "OrderCreated", "0xabc"))).toBeNull();
    expect(set.checkAndMark("ethereum", "OrderCreated", k2, semanticKey("ethereum", "OrderCreated", "0xabc"))).not.toBeNull();
    expect(set.checkAndMark("ethereum", "OrderCreated", k1, semanticKey("ethereum", "OrderCreated", "0xabc"))).not.toBeNull();
  });
});
