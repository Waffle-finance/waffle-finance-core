# Local Recovery Exercise — failed destination leg → permissionless source refund

> Issue: contributor onboarding — a local, deterministic exercise that builds
> operational intuition for how a bridge order progresses through lock, claim,
> and refund paths without live funds or production RPC credentials.
>
> **You need nothing but a checkout and `pnpm install`.** No wallets, no
> funded testnet accounts, no RPC endpoints, no deployed contracts, no
> environment variables. The exercise runs entirely in-process against the
> in-memory HTLC simulators in [`sim.ts`](./sim.ts) — the same faithful
> re-encoding of each chain contract's claim/refund branch logic used by the
> cross-chain differential suite.
>
> Related: [DEVNET_SETUP.md](./DEVNET_SETUP.md) is the *live-network*
> counterpart of this guide — read it only when you deliberately want real
> Sepolia / Stellar testnet / Solana devnet runs.

---

## Table of contents

- [What this exercise demonstrates](#what-this-exercise-demonstrates)
- [Prerequisites](#prerequisites)
- [Running the exercise](#running-the-exercise)
- [Expected state transitions](#expected-state-transitions)
- [Expected output](#expected-output)
- [Troubleshooting by step](#troubleshooting-by-step)
- [Where each behavior lives in the repo](#where-each-behavior-lives-in-the-repo)
- [How CI runs the same scenario](#how-ci-runs-the-same-scenario)

---

## What this exercise demonstrates

A bridge order's funds are never stranded when the destination leg fails:

1. The user locks funds in the **source** HTLC escrow (`Funded`).
2. The **destination leg fails** before any secret is revealed — the resolver
   never creates the destination lock (think crash, exhausted funds, or RPC
   outage).
3. Nobody can claim the source order with a wrong preimage (`InvalidPreimage`).
4. Nobody — including the user — can refund before the timelock expires
   (`NotExpired`).
5. After the timelock expires, even the *real* preimage can no longer claim
   (`Expired`); the refund path is now the only terminal path.
6. The user (or anyone) calls `refundOrder` **directly against the source
   contract** and funds return to the original refund address. The order ends
   in its terminal `Refunded` state. **No coordinator, relayer, or resolver
   authority participates** — this is the recovery property the whole
   architecture guarantees (see the "Coordinator is not in the settlement
   path" invariant in
   [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md#cross-chain-invariants)).

The scenario is implemented once, in
[`recovery-exercise.ts`](./recovery-exercise.ts), and consumed two ways: by
this guide's command, and by the CI test
[`recovery-exercise.test.ts`](./recovery-exercise.test.ts). Fixed inputs
(constant preimage, sha256-derived hashlock, 600 s timelock, fixed ledger
amounts) make the observable output identical on every run.

---

## Prerequisites

| Requirement | Value |
|---|---|
| Node.js | ≥ 22 (matches [`.nvmrc`](../.nvmrc) and `engines`) |
| pnpm | 8.15.0 |
| Installed workspace | `pnpm install` from the repository root |
| SDK build | **Not required** — the e2e vitest config aliases `@wafflefinance/sdk` straight to its TypeScript source |
| RPC endpoints / wallets / env vars | **None** — the exercise reads no environment variables and opens no sockets |

From a genuinely clean setup, the full sequence is:

```bash
git clone https://github.com/Waffle-finance/waffle-finance-core
cd waffle-finance-core
pnpm install
pnpm test:recovery
```

---

## Running the exercise

From the repository root:

```bash
pnpm test:recovery
```

Which is exactly:

```bash
pnpm --filter @wafflefinance/e2e test:recovery
```

To run only the exercise file (skipping the related destination-failure smoke
case), from the `e2e/` directory:

```bash
npx vitest run recovery-exercise.test.ts
```

Expected runtime: a few seconds. Expected cost: zero — no chain is contacted.

---

## Expected state transitions

| Step | Actor / action | Source order state | Destination order | Ledger (escrow ↔ refund address) |
|---|---|---|---|---|
| 1. Source lock | User `createOrder` with `hashlock = sha256(fixed preimage)`, 600 s timelock | `Funded` | none | `5000n → 4000n` user balance; escrow holds `1000n` |
| 2. Destination failure | Resolver destination-lock call throws before creating any order | `Funded` | never created; lookup throws `OrderNotFound` | unchanged |
| 3. Wrong-secret claim | Beneficiary claims with an invalid preimage | `Funded` (claim rejected `InvalidPreimage`) | — | unchanged |
| 4. Premature refund | Anyone calls `refundOrder` with the timelock unexpired | `Funded` (refund rejected `NotExpired`) | — | unchanged |
| 5. Timelock expiry | Clock advances 601 s; late claim with the real preimage | `Funded` (claim rejected `Expired`) — refund path still open | — | unchanged |
| 6. Permissionless refund | Anyone calls `refundOrder` after expiry | **`Refunded` (terminal)** | — | escrow cleared; user balance restored to `5000n` |

Terminal state assertions made by the test (and visible in the report):

- final source status is `Refunded`;
- the escrow entry is deleted and the refund address balance is restored;
- `coordinatorAuthorityUsed` is `false`.

---

## Expected output

The runner prints a stable, step-by-step report. Shape (abridged; the
`observed` values are identical on every run because the inputs are fixed):

```
WaffleFinance local recovery exercise — failed destination leg → permissionless source refund

[ok] 1-source-lock — createOrder(hashlock=sha256(fixed preimage), timelock=600s) on the EVM HTLC simulator
        expected: order status becomes Funded; funds move from the refund address into the source escrow
        observed: status=Funded; refundBalance=4000n; escrow=1000n
[ok] 2-destination-failure — resolver destination-lock call fails; no destination order is created
        expected: destination leg reports the failure; destination order lookup throws OrderNotFound; source order remains Funded
        observed: destination error="destination unavailable"; destinationOrderNotFound=true; sourceStatus=Funded
[ok] 3-invalid-preimage-rejected — claimOrder(wrong preimage) against the source order
        expected: rejected with InvalidPreimage; order stays Funded
        observed: rejectedWith=InvalidPreimage:true; status=Funded
[ok] 4-refund-before-expiry-rejected — refundOrder(srcId) with 600s of the timelock still remaining
        expected: rejected with NotExpired; order stays Funded
        observed: rejectedWith=NotExpired:true; status=Funded
[ok] 5-expiry-late-claim-rejected — advanceTime(601s) then claimOrder(real preimage)
        expected: claim rejected with Expired even with the valid preimage; order stays Funded
        observed: rejectedWith=Expired:true; status=Funded
[ok] 6-permissionless-source-refund — refundOrder(srcId) called directly against the source HTLC — no coordinator, relayer, or resolver authority
        expected: refund succeeds; terminal status Refunded; escrow returns funds to the refund address
        observed: refundSucceeded=true; status=Refunded; refundBalance=5000n; escrowRemaining=none

final source status: Refunded
final refund balance: 5000n
coordinator authority used: false
exercise result: PASS
```

Any `[FAIL` line means a documented expectation diverged from simulator
behavior — that is a real bug in either the contract logic encoding
(`sim.ts`), the contracts themselves, or this guide. Do not "fix" the test to
match a divergence; investigate it.

---

## Troubleshooting by step

| Symptom | Step that fails | Meaning | What to do |
|---|---|---|---|
| `InvalidHashlock` or `InvalidTimelock` on step 1 | 1 | The fixed commitment no longer satisfies the contracts' `[300, 86400]` s timelock bounds or the hashlock format changed | Re-check `EXERCISE_TIMELOCK_SECONDS` and `EXERCISE_HASHLOCK` against [`sim.ts`](./sim.ts) bounds and the contract constants |
| Step 2 reports a destination order exists | 2 | The failure injection changed shape — the destination leg is being created somewhere | Keep the destination leg creation strictly before any secret reveal; the scenario must model a *pre-reveal* failure |
| `rejectedWith=InvalidPreimage:false` | 3 | The claim path accepted a preimage that does not hash to the hashlock | This is a settlement-rule regression — compare `claimOrder` in [`sim.ts`](./sim.ts) against the chain contract's claim branch before anything else |
| `rejectedWith=NotExpired:false` | 4 | Refund was permitted before expiry — funds could be pulled early | Treat as a contract-level bug; the EVM/Soroban/Solana tests (`pnpm --filter @wafflefinance/contracts test`, `cd soroban && cargo test`) are the next cross-check |
| `rejectedWith=Expired:false` | 5 | A late claim with the valid preimage still paid the beneficiary after the user's refund window opened | Same as above — the refund path must be the only terminal path after expiry |
| Step 6 shows `refundSucceeded=false` | 6 | The permissionless refund path itself broke | Escalate immediately: this is the no-operator-recovery guarantee, not a test convenience |
| Report says `coordinator authority used: true` | 6 | Someone wired a service into the exercise | Remove it; the exercise must demonstrate recovery without any coordinator/relayer/resolver authority |
| Test runner cannot resolve `@wafflefinance/sdk/secrets` | any | Dependencies are not installed (the vitest aliases were never loaded) | Run `pnpm install` from the repository root; no SDK build step is needed |
| You are asked for env vars / RPC URLs | any | You are running the devnet suite, not this exercise | Re-run `pnpm test:recovery`; leave `RUN_DEVNET_E2E` unset (see [DEVNET_SETUP.md](./DEVNET_SETUP.md)) |

---

## Where each behavior lives in the repo

| Exercise behavior | Production counterpart |
|---|---|
| Lock / claim / refund state machine (`Funded → Claimed / Refunded`) | `contracts/contracts/HTLCEscrow.sol` (EVM), `soroban/` HTLC contract (Stellar), Anchor HTLC program (Solana) — lifecycle table in [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) |
| sha256 preimage commitment rule | [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md#cross-chain-invariants) invariant 2 (single preimage, both legs) |
| Timelock asymmetry and expiry semantics | [`timelock-boundary.ts`](./timelock-boundary.ts) fixtures and [`timelock-boundary.test.ts`](./timelock-boundary.test.ts) |
| Destination-failure refund handling (service layer) | `relayer/src/services/recovery-service.ts` and `refund-watchdog.ts` — the four-layer refund table in the root [README.md](../README.md) |
| Permissionless on-chain recovery (user-facing procedure) | [docs/SAFE_RECOVERY_GUIDE.md](../docs/SAFE_RECOVERY_GUIDE.md) |
| Live-network variant of this scenario | [DEVNET_SETUP.md](./DEVNET_SETUP.md) |

---

## How CI runs the same scenario

The **Repository Validation** workflow
([`.github/workflows/validate.yml`](../.github/workflows/validate.yml)) runs a
`recovery-exercise` job on every push and pull request that executes
`pnpm test:recovery`. The job runs the identical fixed-input scenario as this
guide, so the documented expectations cannot drift from the exercised
behavior: if a settlement-rule change breaks any step, both the local exercise
and CI fail on the same line of the report.

The command is part of the CI-enforced command contract — see the e2e package
table in [docs/COMMANDS.md](../docs/COMMANDS.md).
