/**
 * Deterministic selection of an eligible route/order candidate.
 *
 * Lower numeric priorities are selected first. Candidates with equal priority
 * are ordered by canonical chain ID, order ID, then route ID using
 * locale-independent string comparison. Eligibility and minimum stake are
 * checked before priority is considered, so rank cannot make an invalid
 * candidate selectable.
 */
export interface RouteCandidate {
  /** Canonical, stable identifier for the source chain. */
  readonly chainId: string;
  /** Canonical order identifier, stable across process restarts. */
  readonly orderId: string;
  /** Stable identifier for the route. */
  readonly routeId: string;
  /** Lower values indicate higher priority. */
  readonly priority: number;
  readonly routeEligible: boolean;
  readonly orderEligible: boolean;
  /** Stake values must use the same chain-native unit. */
  readonly stake: bigint;
  readonly minStake: bigint;
}

/**
 * Select the highest-priority eligible candidate, resolving ties without
 * relying on candidate enumeration order, locale, or wall-clock timing.
 */
export function selectRouteCandidate(
  candidates: readonly RouteCandidate[],
): RouteCandidate | undefined {
  const eligible = candidates.filter(
    (candidate) =>
      candidate.routeEligible &&
      candidate.orderEligible &&
      candidate.stake >= candidate.minStake,
  );

  for (const candidate of eligible) {
    if (!Number.isFinite(candidate.priority)) {
      throw new RangeError(`Candidate priority must be finite: ${candidate.orderId}`);
    }
  }

  eligible.sort(compareCandidates);
  return eligible[0];
}

function compareCandidates(a: RouteCandidate, b: RouteCandidate): number {
  if (a.priority !== b.priority) return a.priority < b.priority ? -1 : 1;
  return (
    compareStrings(a.chainId, b.chainId) ||
    compareStrings(a.orderId, b.orderId) ||
    compareStrings(a.routeId, b.routeId)
  );
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
