import { describe, expect, it } from "vitest";
import pino from "pino";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  ORDER_SCENARIOS,
  sourceChain,
  destinationChain,
  validateScenarioCatalogue,
} from "@wafflefinance/test-utils/scenarios";
import { orderIdFromHashlock } from "@wafflefinance/sdk/shared-utils";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository, type AnnounceOrderInput } from "../src/persistence/orders-repo.js";
import { OrderService } from "../src/services/order-service.js";

/**
 * Shared typed scenario fixtures — coordinator consumer.
 *
 * The e2e simulators and the coordinator's own tests previously modelled
 * similar order scenarios with independently handwritten identifiers, amounts,
 * deadlines, and terminal states. These tests consume the SAME shared
 * catalogue (@wafflefinance/test-utils/scenarios) that the e2e and SDK suites
 * use, mapping each scenario onto the coordinator's real announce schema and
 * driving the order service through the lifecycle the scenario declares.
 *
 * Determinism: identifiers and amounts come from the catalogue (literal
 * preimage → derived hashlock/publicId; explicit chain units). Nothing here
 * reads the wall clock, and no test performs RPC.
 *
 * Production code never imports this module: the catalogue lives in
 * @wafflefinance/test-utils, a package with no production consumers, and the
 * fixture amounts are deliberately unrealistic (e.g. 0.001 ETH legs) so they
 * can never be mistaken for production defaults.
 */

const log = pino({ level: "silent" });

/**
 * Map a shared scenario onto the coordinator's announce schema.
 *
 * Amounts are converted from the scenario's explicit chain unit to the
 * coordinator's canonical decimal-string amounts without hidden scaling.
 */
function announceInputFor(
  scenario: (typeof ORDER_SCENARIOS)[number]
): AnnounceOrderInput {
  return {
    direction: scenario.direction,
    hashlock: scenario.ids.hashlock,
    srcChain: sourceChain(scenario.direction),
    srcAddress: scenario.ids.srcAddress,
    srcAsset: "native",
    srcAmount: scenario.srcAmount.value,
    srcSafetyDeposit: scenario.safetyDeposit.value,
    dstChain: destinationChain(scenario.direction),
    dstAddress: scenario.ids.dstAddress,
    dstAsset: "native",
    dstAmount: scenario.dstAmount.value,
  };
}

async function freshService(): Promise<OrderService> {
  const dir = mkdtempSync(resolve(tmpdir(), "wafflefinance-scenarios-"));
  const db = await openDatabase(`file:${dir}/scenario.db`);
  const repo = new OrdersRepository(db);
  return new OrderService(repo, log, { enableCache: false });
}

describe("shared scenario catalogue — coordinator consumer", () => {
  it("the catalogue itself is structurally valid", () => {
    const problems = validateScenarioCatalogue();
    expect(problems).toEqual({});
  });

  it("every scenario's publicId matches the SDK's canonical derivation", () => {
    for (const scenario of ORDER_SCENARIOS) {
      expect(orderIdFromHashlock(scenario.ids.hashlock)).toBe(scenario.ids.publicId);
    }
  });

  it("every scenario can be announced to the real order service", async () => {
    const svc = await freshService();
    for (const scenario of ORDER_SCENARIOS) {
      const order = await svc.announce(announceInputFor(scenario));
      expect(order.hashlock).toBe(scenario.ids.hashlock);
      expect(order.publicId).toBe(scenario.ids.publicId);
      expect(order.status).toBe("announced");
    }
  });

  it("scenarios declaring a src_locked prefix reach src_locked", async () => {
    const svc = await freshService();
    for (const scenario of ORDER_SCENARIOS.filter((s) => s.observedPrefix === "src_locked")) {
      const order = await svc.announce(announceInputFor(scenario));
      await svc.recordSrcLock({
        publicId: order.publicId,
        orderId: scenario.ids.srcChainOrderId,
        txHash: scenario.ids.srcTxHash,
        blockNumber: 1,
        timelock: scenario.srcTimelockSeconds,
      });
      expect((await svc.get(order.publicId))?.status).toBe("src_locked");
    }
  });

  it("refunded scenarios reach their declared terminal status through the refund path", async () => {
    const svc = await freshService();
    for (const scenario of ORDER_SCENARIOS.filter((s) => s.terminalStatus === "refunded")) {
      const order = await svc.announce(announceInputFor(scenario));
      await svc.recordSrcLock({
        publicId: order.publicId,
        orderId: scenario.ids.srcChainOrderId,
        txHash: scenario.ids.srcTxHash,
        blockNumber: 1,
        timelock: scenario.srcTimelockSeconds,
      });
      await svc.markStatus(order.publicId, "refunded");
      expect((await svc.get(order.publicId))?.status).toBe("refunded");
    }
  });

  it("claimed scenarios complete through secret reveal and completion", async () => {
    const svc = await freshService();
    for (const scenario of ORDER_SCENARIOS.filter((s) => s.terminalStatus === "claimed")) {
      const order = await svc.announce(announceInputFor(scenario));
      await svc.recordSrcLock({
        publicId: order.publicId,
        orderId: scenario.ids.srcChainOrderId,
        txHash: scenario.ids.srcTxHash,
        blockNumber: 1,
        timelock: scenario.srcTimelockSeconds,
      });
      await svc.recordDstLock({
        publicId: order.publicId,
        orderId: scenario.ids.dstChainOrderId,
        txHash: scenario.ids.dstTxHash,
        blockNumber: 2,
        timelock: scenario.dstTimelockSeconds,
        resolver: null,
      });
      await svc.recordSecret(order.publicId, scenario.ids.preimage, scenario.ids.dstTxHash);
      await svc.markStatus(order.publicId, "completed");
      expect((await svc.get(order.publicId))?.status).toBe("completed");
    }
  });
});
