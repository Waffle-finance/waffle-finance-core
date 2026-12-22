import { describe, expect, it } from "vitest";
import {
  selectRouteCandidate,
  type RouteCandidate,
} from "../src/route-scheduler.js";

function candidate(
  overrides: Partial<RouteCandidate> = {},
): RouteCandidate {
  return {
    chainId: "eip155:1",
    orderId: "order-1",
    routeId: "ethereum-soroban",
    priority: 1,
    routeEligible: true,
    orderEligible: true,
    stake: 100n,
    minStake: 100n,
    ...overrides,
  };
}

describe("selectRouteCandidate", () => {
  it("selects the same equal-priority candidate for shuffled input", () => {
    const candidates = [
      candidate({ orderId: "order-c" }),
      candidate({ chainId: "eip155:10", orderId: "order-a" }),
      candidate({ orderId: "order-b", routeId: "route-z" }),
      candidate({ orderId: "order-b", routeId: "route-a" }),
    ];

    for (const shuffled of [
      candidates,
      [...candidates].reverse(),
      [candidates[1], candidates[3], candidates[0], candidates[2]],
      [candidates[2], candidates[0], candidates[3], candidates[1]],
    ]) {
      const selected = selectRouteCandidate(shuffled);
      expect(selected).toMatchObject({
        chainId: "eip155:1",
        orderId: "order-b",
        routeId: "route-a",
      });
    }
  });

  it("uses priority before stable identifiers when priorities differ", () => {
    const selected = selectRouteCandidate([
      candidate({ orderId: "order-a", priority: 2 }),
      candidate({ orderId: "order-z", priority: 1 }),
    ]);

    expect(selected?.orderId).toBe("order-z");
  });

  it("prioritizes only candidates that pass route, order, and stake checks", () => {
    const selected = selectRouteCandidate([
      candidate({ orderId: "route-ineligible", priority: -100, routeEligible: false }),
      candidate({ orderId: "order-ineligible", priority: -90, orderEligible: false }),
      candidate({ orderId: "under-staked", priority: -80, stake: 99n }),
      candidate({ orderId: "eligible", priority: 5, stake: 100n, minStake: 100n }),
    ]);

    expect(selected?.orderId).toBe("eligible");
  });

  it("returns undefined when no candidate is eligible", () => {
    expect(
      selectRouteCandidate([
        candidate({ routeEligible: false }),
        candidate({ stake: 99n }),
      ]),
    ).toBeUndefined();
  });

  it("rejects a non-finite priority on an otherwise eligible candidate", () => {
    expect(() => selectRouteCandidate([candidate({ priority: Number.NaN })]))
      .toThrow(RangeError);
  });
});
