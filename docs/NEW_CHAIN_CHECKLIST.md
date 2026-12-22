# New Chain Integration Checklist

> **Owner:** Engineering team
> **Purpose:** The single, end-to-end obligation list for adding support for
> another chain. Supporting a chain affects contracts, SDK adapters,
> coordinator listeners, resolver/relayer behavior, frontend wallets, tests,
> deployment artifacts, and operations — a partial integration can look
> complete in one package while being unable to settle safely.
> **Derived from:** [ARCHITECTURE.md](ARCHITECTURE.md) (lifecycle,
> per-chain divergence table, cross-chain invariants),
> [CONTRIBUTOR_HANDBOOK.md](CONTRIBUTOR_HANDBOOK.md) (package boundaries and
> the listener change-map row),
> [SOLANA_OPERATOR_GUIDE.md](SOLANA_OPERATOR_GUIDE.md) and
> [SOROBAN_OPERATOR_GUIDE.md](SOROBAN_OPERATOR_GUIDE.md) (the two reference
> chain-integration audits),
> [OPERATIONS.md](OPERATIONS.md), [DEPLOYMENT_MANIFEST.md](DEPLOYMENT_MANIFEST.md),
> [SAFE_RECOVERY_GUIDE.md](SAFE_RECOVERY_GUIDE.md), and the per-package
> validation commands in [COMMANDS.md](COMMANDS.md).

Every row links the obligation to its current implementation location and the
command that validates it. All commands below exist in this repository; they
are the CI-enforced command surface documented in
[COMMANDS.md](COMMANDS.md#command-contract). Work top to bottom — a chain
that cannot satisfy the settlement rows must not ship the user-flow rows.

---

## Table of contents

- [How to use this checklist](#how-to-use-this-checklist)
- [A. Settlement contract and lifecycle semantics](#a-settlement-contract-and-lifecycle-semantics)
- [B. Timelock asymmetry and finality model](#b-timelock-asymmetry-and-finality-model)
- [C. Event identity and listener coverage](#c-event-identity-and-listener-coverage)
- [D. SDK adapter, exports, and bindings](#d-sdk-adapter-exports-and-bindings)
- [E. Coordinator integration](#e-coordinator-integration)
- [F. Relayer settlement routes and recovery behavior](#f-relayer-settlement-routes-and-recovery-behavior)
- [G. Resolver registry and resolver runner](#g-resolver-registry-and-resolver-runner)
- [H. Units, decimals, and asset identity](#h-units-decimals-and-asset-identity)
- [I. Frontend wallet and user flow](#i-frontend-wallet-and-user-flow)
- [J. E2E differential harness and recovery exercise](#j-e2e-differential-harness-and-recovery-exercise)
- [K. Deployment artifacts and environment configuration](#k-deployment-artifacts-and-environment-configuration)
- [L. Route and API catalog surfaces](#l-route-and-api-catalog-surfaces)
- [M. Security review](#m-security-review)
- [N. Operator readiness and on-chain recovery](#n-operator-readiness-and-on-chain-recovery)
- [Intentionally unsupported components](#intentionally-unsupported-components)

---

## How to use this checklist

1. Copy this file into the chain's tracking issue or a PR comment and tick
   rows as they land. A row is ticked only when its validation command has
   actually been run for the new chain's code paths — not when the code
   merely exists.
2. Each section's **Implementation** column names where the change belongs
   today; the **Validation** column names the command that proves it. Where
   an existing chain already implements the row, link that file as the
   pattern to mirror.
3. Components the chain deliberately will not support are not omitted — they
   are recorded in [Intentionally unsupported components](#intentionally-unsupported-components)
   with the review prompt and boundary register below.

---

## A. Settlement contract and lifecycle semantics

The chain must provide an HTLC escrow whose lock/claim/refund lifecycle
matches the cross-chain lifecycle in
[ARCHITECTURE.md](ARCHITECTURE.md#order-lifecycle-and-event-flow):
`Funded → Claimed` on valid preimage before expiry; `Funded → Refunded`
after expiry, callable by anyone.

| Obligation | Implementation | Validation |
|---|---|---|
| HTLC escrow contract (create/claim/refund/read) enforcing `sha256(preimage) == hashlock` and absolute timelock refund | EVM pattern: [contracts/contracts/HTLCEscrow.sol](../contracts/contracts/HTLCEscrow.sol) · Soroban pattern: [soroban/](../soroban/README.md) `wafflefinance-htlc` · Solana pattern: Anchor HTLC program (see [SOLANA_OPERATOR_GUIDE.md](SOLANA_OPERATOR_GUIDE.md)) | `pnpm --filter @wafflefinance/contracts test`, `cd contracts && forge test` (EVM); `cd soroban && cargo test` (Soroban); Anchor test suite for Solana |
| Resolver registry contract (stake/slash/active) kept separate from escrow settlement — invariant 5 in [ARCHITECTURE.md](ARCHITECTURE.md#cross-chain-invariants) | EVM: [contracts/contracts/ResolverRegistry.sol](../contracts/contracts/ResolverRegistry.sol) · Soroban: `wafflefinance-resolver-registry` | Same contract suites as above, registry tests included |
| No pooled funds; per-order balance identity under all transitions | EVM: Foundry invariant campaign `contracts/test/foundry/InvariantHTLCEscrow.t.sol` · equivalents for the new chain's fuzz harness | `cd contracts && forge test --match-contract "InvariantHTLCEscrowTest"` and the new chain's property suite |
| Pull-payment fallback when direct value transfer fails (or an equivalent safe-credit mechanism) | [contracts/contracts/HTLCEscrow.sol](../contracts/contracts/HTLCEscrow.sol) `withdraw()` path; document the new chain's equivalent | Documented in the chain's operator guide; asserted in its property tests |

## B. Timelock asymmetry and finality model

Destination (resolver) refund windows must close before source (user) refund
windows open; the chain's finality semantics must be encoded in listener
confirmations and reconciler replay, per the divergence table in
[ARCHITECTURE.md](ARCHITECTURE.md#settlement-layer-the-contracts).

| Obligation | Implementation | Validation |
|---|---|---|
| Destination/source timelock asymmetry preserved for every route pairing the chain participates in | SDK create-order helpers and route registry enforce it at construction ([ARCHITECTURE.md](ARCHITECTURE.md#cross-chain-invariants) invariant 1) | `pnpm --filter @wafflefinance/e2e exec vitest run timelock-boundary.test.ts` |
| Finality handling: confirmation depth / finalized-commitment gating before cross-chain release | Per-chain listeners (see section C) — mirror the Solana finalized-tier handling in [SOLANA_OPERATOR_GUIDE.md](SOLANA_OPERATOR_GUIDE.md) and the Soroban immediate-finality notes in [SOROBAN_OPERATOR_GUIDE.md](SOROBAN_OPERATOR_GUIDE.md) | New chain's listener tests in coordinator and resolver suites (section C commands) |
| Reconciliation replay window defined for the chain's finality cadence (~48 h equivalent) | [coordinator/src/reconciliation/reconciler.ts](../coordinator/src/reconciliation/reconciler.ts) chain cursor column + migration | `pnpm --filter @wafflefinance/coordinator test` |

## C. Event identity and listener coverage

Order events must have a stable identity the coordinator, resolver, and
relayer agree on; listeners exist per service (they are deliberately not
shared — see the handbook's coupling notes).

| Obligation | Implementation | Validation |
|---|---|---|
| Coordinator listener for the chain's `OrderCreated` / claim / refund events, writing order state | `coordinator/src/listeners/` — existing `ethereum/soroban/solana` listener modules are the pattern | `pnpm --filter @wafflefinance/coordinator test` |
| Resolver listener for the same events (relay-only, no order store) | `resolver/src/listeners/` | `pnpm --filter @wafflefinance/resolver test` |
| Normalized relay-event shape the relayer consumes | `relayer/src/events/relay-event.ts` | `pnpm --filter @wafflefinance/relayer test` |
| Reconciler replay covers the chain's events idempotently | [coordinator/src/reconciliation/reconciler.ts](../coordinator/src/reconciliation/reconciler.ts) | `pnpm --filter @wafflefinance/coordinator test` |
| RPC degradation behavior (timeout/backoff/cursor safety) for the new chain's RPC quirks | Per-service RPC-degradation tests — see [RPC_DEGRADATION_TEST_MATRIX.md](RPC_DEGRADATION_TEST_MATRIX.md) | Each service's `test/rpc-degradation.test.ts` |

## D. SDK adapter, exports, and bindings

The SDK owns the client-side contract for the chain; consumers import it two
ways (built `dist/` for services, aliased source for frontend/e2e).

| Obligation | Implementation | Validation |
|---|---|---|
| `IHTLCClient` adapter implementing create/claim/refund/read for the chain | [packages/sdk/src/htlc-client.ts](../packages/sdk/src/htlc-client.ts) interface; adapters live under `packages/sdk/src/<chain>/` mirroring `ethereum/`, `soroban/`, `solana/` | `pnpm --filter @wafflefinance/sdk build && pnpm --filter @wafflefinance/sdk test` |
| Subpath exports entry (and `files`/`exports` map) for the chain's surfaces | [packages/sdk/package.json](../packages/sdk/package.json) `exports` map | `pnpm validate:manifests` and `pnpm --filter @wafflefinance/sdk verify:subpaths` |
| Both consumption modes still type-check (built dist and aliased source) | SDK consumer tsconfigs | `pnpm --filter @wafflefinance/sdk typecheck:consumers` |
| Generated bindings regenerated when the chain contract's entrypoints change | Soroban pattern: `soroban/scripts/regen-bindings.sh` writing [packages/sdk/src/soroban/](../packages/sdk/src/soroban/) bindings | Re-run the chain's bindings script, then the SDK build/test commands above |
| Release note entry for every SDK surface the chain adds (taxonomy: additive at minimum) | [packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md](../packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md) | `pnpm validate:sdk-release-notes` at release prep |

## E. Coordinator integration

The coordinator owns order metadata (never settlement truth) — its state
machine, schema, and announce validation must know the chain.

| Obligation | Implementation | Validation |
|---|---|---|
| Order state machine extended for the chain's events, in BOTH duplicated implementations | [packages/sdk/src/state-machine/](../packages/sdk/src/state-machine/) and `coordinator/src/state-machine/order-machine.ts` | `pnpm --filter @wafflefinance/sdk test` and `pnpm --filter @wafflefinance/coordinator test` |
| Persistence schema: `Chain`/`Direction` constraints plus a per-chain replay cursor column, via migration | `coordinator/migrations/` (Solana precedent: `002_solana_support.sql`) and `coordinator/src/persistence/schema.sql` | `TEST_WITH_POSTGRES=true pnpm --filter @wafflefinance/coordinator test` |
| Announce validation accepts the chain's direction/asset pairs | `coordinator/src/validation/announce.ts` | `pnpm --filter @wafflefinance/coordinator test` |
| Coordinator REST API surface unchanged or versioned for its consumers; typed SDK client stays in lockstep | `coordinator/src/server/routes/` and [packages/sdk/src/coordinator/](../packages/sdk/src/coordinator/) client | Route catalog check below (section L) plus both packages' test suites |

## F. Relayer settlement routes and recovery behavior

| Obligation | Implementation | Validation |
|---|---|---|
| Route table extended for the chain's settlement routes — the table's own comment says to extend it on onboarding | `relayer/src/services/route-validator.ts` `SUPPORTED_SETTLEMENT_ROUTES` | `pnpm --filter @wafflefinance/relayer test` |
| Destination-lock execution path for the chain, including fee/deposit handling | Relayer order-processing routes under `relayer/src/` | `pnpm --filter @wafflefinance/relayer test:smoke` |
| Idempotent double-claim/refund protection for the chain's leg | Relayer idempotency suite | `pnpm --filter @wafflefinance/relayer test:idempotency` |
| Refund watchdog and recovery-service handlers for the chain's failure modes | [relayer/src/services/recovery-service.ts](../relayer/src/services/recovery-service.ts) and `refund-watchdog.ts` | `pnpm --filter @wafflefinance/relayer test` plus `pnpm test:recovery` for the permissionless backstop |

## G. Resolver registry and resolver runner

| Obligation | Implementation | Validation |
|---|---|---|
| On-chain resolver registry entries for the chain (stake, slash, active) wired into the registry contract of section A | Registry contracts in section A; resolver registration flow in the resolver package | `pnpm --filter @wafflefinance/resolver test` |
| Resolver config-summary preflight (`wafflefinance-resolver config-summary`) lists the chain with credentials redacted | `resolver/src/` config and health modules | `pnpm --filter @wafflefinance/resolver test` |

## H. Units, decimals, and asset identity

Units are the classic silent killer of partial integrations — the Solana
guide's mock-mint vs official USDC decimal audit is the pattern to repeat.

| Obligation | Implementation | Validation |
|---|---|---|
| Asset mapping rows for the chain's tokens in every supported pairing (pivoting through Ethereum where no direct mapping exists) | `packages/sdk/src/assets/` resolvers | `pnpm --filter @wafflefinance/sdk test` |
| Decimal/mint identity verified against the canonical token (not a devnet mock) before settlement paths ship | Pattern: token-mint verification section of [SOLANA_OPERATOR_GUIDE.md](SOLANA_OPERATOR_GUIDE.md) | Documented in the chain's operator guide; asset tests above |
| Route registry entries for every direction/token-group/network combination the chain enables | `packages/sdk/src/routes/` registry | `pnpm --filter @wafflefinance/sdk test` |

## I. Frontend wallet and user flow

| Obligation | Implementation | Validation |
|---|---|---|
| Wallet connection for the chain in the bridge flow | `frontend/src/hooks/` and `frontend/src/features/bridge/` | `pnpm --filter @wafflefinance/frontend test` |
| Token selector offers only resolvable pairs for the chain | `frontend/src/components/TokenSelector.tsx` | Same suite |
| Mainnet-gated code paths compile both with and without the mainnet flag | Frontend network gating (`src/config/networks.test.ts` asserts the default) | CI matrix legs in [frontend.yml](../.github/workflows/frontend.yml); locally `VITE_MAINNET_ENABLED=true pnpm --filter @wafflefinance/frontend test` |
| Production bundle builds | `pnpm --filter @wafflefinance/frontend build` | Same command |

## J. E2E differential harness and recovery exercise

| Obligation | Implementation | Validation |
|---|---|---|
| In-memory HTLC simulator encoding the chain's claim/refund branch faithfully (sha256 acceptance rules, expiry semantics) | [e2e/sim.ts](../e2e/sim.ts) — existing `EvmHtlcSim` / `SorobanHtlcSim` / `SolanaHtlcSim` are the patterns | `pnpm test:e2e` |
| Simulator registered in the shared chain fixture set so cross-chain differential cases run against it | [e2e/service-harness.ts](../e2e/service-harness.ts) `defaultChains()` | `pnpm test:e2e` |
| Lifecycle invariant cases pass for the new simulator | [e2e/lifecycle-cases.test.ts](../e2e/lifecycle-cases.test.ts) | `pnpm --filter @wafflefinance/e2e exec vitest run lifecycle-cases.test.ts` |
| Permissionless recovery still holds with the chain as either leg: failed destination leg → permissionless source refund, no coordinator authority | [e2e/recovery-exercise.ts](../e2e/recovery-exercise.ts) and [e2e/RECOVERY_EXERCISE.md](../e2e/RECOVERY_EXERCISE.md) | `pnpm test:recovery` |

## K. Deployment artifacts and environment configuration

| Obligation | Implementation | Validation |
|---|---|---|
| Deployment record for the chain's contracts added to the canonical manifest | `deployments.testnet.json` — flow documented in [DEPLOYMENT_MANIFEST.md](DEPLOYMENT_MANIFEST.md) | `pnpm validate:deployments` |
| Every new env var (RPC URLs, contract/program ids, ports, keys) added to `env.example` in the same PR | [env.example](../env.example) | `pnpm validate:docs` (env-coverage checks) |
| README deployed-contracts table and operator docs updated for the chain's addresses | Root [README.md](../README.md) table + [OPERATIONS.md](OPERATIONS.md) | `pnpm validate:deployments` and `pnpm validate:docs` |
| Contract-address references stay consistent across manifest, env, docs | Deployment drift runbook | Same commands |

## L. Route and API catalog surfaces

| Obligation | Implementation | Validation |
|---|---|---|
| Route catalog regenerated after coordinator/relayer/resolver route changes for the chain | `docs/ROUTE_CATALOG.md` (generated — do not hand-edit) | `node scripts/generate-route-catalog.mjs --check` |
| Route metadata entry for each new route | `scripts/route-catalog-meta.mjs` | `node scripts/generate-route-catalog.mjs --check` |
| Coordinator/relayer/resolver health endpoints unchanged or re-documented | Service health modules listed in [HEALTH_DASHBOARD.md](HEALTH_DASHBOARD.md) | `pnpm validate:health-deployment` |

## M. Security review

Mainnet-gating is independent of CI: a green build never authorizes mainnet
traffic (see `.github/RELEASE_CHECKLIST.md` §5).

| Obligation | Implementation | Validation |
|---|---|---|
| Static analysis analog for the chain's contract surface (Slither is the EVM precedent; baseline-suppression file with owner + rationale for accepted findings) | EVM: `contracts/.slither-baseline.json`, `contracts/.slither.config.json` | `pnpm --filter @wafflefinance/contracts analyze:ci` |
| Property/fuzz adversarial harness for the chain's state machine (Soroban `harness.rs` precedent) | Chain's contract test tree | Chain's fuzz command (e.g. `cd soroban && cargo test`) with `PROPTEST_CASES` raised |
| Independent security audit scheduled/recorded for the chain's settlement surface before mainnet enablement | `.github/RELEASE_CHECKLIST.md` §5a records the approval reference | Release checklist sign-off |
| Audit-critical dependencies introduced by the chain (chain SDK, crypto primitives) labeled for the major-upgrade checklist | `docs/DEPENDENCY_POLICY.md` §4.3 critical-package list | `pnpm validate:deps` |

## N. Operator readiness and on-chain recovery

Operations must be able to run the chain on day one, and users must be able
to recover without any operator.

| Obligation | Implementation | Validation |
|---|---|---|
| Operator guide for the chain mirroring the two existing audits — trust model, lifecycle, finality, units/rent/TTL semantics, RPC degradation, readiness checklist, recovery procedures | Patterns: [SOLANA_OPERATOR_GUIDE.md](SOLANA_OPERATOR_GUIDE.md), [SOROBAN_OPERATOR_GUIDE.md](SOROBAN_OPERATOR_GUIDE.md) | Doc review + `pnpm validate:docs` (links and command references resolve) |
| Deployment checklist entries and service startup order updated for the chain | [OPERATIONS.md](OPERATIONS.md) deployment checklist | `pnpm validate:docs` |
| Readiness/probe configuration for the chain's RPC in each service that touches it | Service readiness modules per [HEALTH_DASHBOARD.md](HEALTH_DASHBOARD.md) | `pnpm validate:health-deployment` |
| Safe-recovery guide section for the chain: permissionless claim and refund procedures, error tables (`NotExpired`, `InvalidPreimage`, archived/expired entries) | [SAFE_RECOVERY_GUIDE.md](SAFE_RECOVERY_GUIDE.md) | Doc review + `pnpm validate:docs` |
| On-chain recovery verified end to end for the chain (the invariant that no coordinator authority is required) | Exercise path: [e2e/RECOVERY_EXERCISE.md](../e2e/RECOVERY_EXERCISE.md) | `pnpm test:recovery` |

---

## Intentionally unsupported components

Some chains deliberately will not support every surface (direct
Stellar↔Solana asset resolution is the standing example — see the "not yet"
directions in [packages/sdk/README.md](../packages/sdk/README.md)). An
unsupported component is a scope boundary, not a gap: it must be reviewed
and recorded, never left implicit.

### Review prompt

For each row of sections A–N that the chain will NOT satisfy, answer in the
tracking issue or PR:

> **Component:** `<row/section and the specific capability omitted>`
> **Unsupported because:** `<technical or product reason — e.g. no direct
> asset mapping exists; finality model cannot meet the refund-window
> invariant; wallet provider lacks the required signing mode>`
> **Boundary:** `<what remains true without it — e.g. routes through this
> pairing are rejected at announce-validation, not silently routed>`
> **Failure mode if missing:** `<what would break if a caller reached the
> unsupported path anyway — must be an explicit rejection, never a hang or a
> partial lock>`
> **Tracking:** `<issue or docs/TECHNICAL_DEBT.md TD-NNN id>`

A second reviewer confirms the stated failure mode is actually implemented
as an explicit rejection. The reviewer prompt is the same for every entry:
*"Show me the code path and the test that prove an unsupported call fails
closed."*

### Boundary register

Record completed boundary entries in the chain's operator guide under an
"Unsupported components" heading and in this file's tracking issue. The
register is the answer reviewers and operators read when they ask "why can't
this bridge do X on chain Y" — it must state the boundary, the explicit
rejection path, and the tracking id, in one place per chain.
