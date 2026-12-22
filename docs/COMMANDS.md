# Command contract

This document is the canonical map of the repository's build, test, lint, and
smoke-test entry points. Every workspace package listed here commits to the
script surface described below, and CI enforces it: if a package drops or
renames one of these scripts, `pnpm validate:commands` (and the
**Command Contract** CI job) fails.

If you change a `scripts` block in any `package.json`, or add a new workspace
package, update this document **and** the contract table in
[`scripts/validate-commands.mjs`](../scripts/validate-commands.mjs) in the
same change.

## TL;DR — which command do I run?

| I changed… | Run this |
| --- | --- |
| Solidity contracts (`contracts/`) | `pnpm --filter @wafflefinance/contracts test` |
| Soroban contracts (`soroban/`) | `cd soroban && cargo test` |
| SDK (`packages/sdk/`) | `pnpm --filter @wafflefinance/sdk build && pnpm --filter @wafflefinance/sdk test` |
| Coordinator (`coordinator/`) | `pnpm --filter @wafflefinance/coordinator test` |
| Relayer (`relayer/`) | `pnpm --filter @wafflefinance/relayer test` |
| Resolver (`resolver/`) | `pnpm --filter @wafflefinance/resolver test` |
| Frontend (`frontend/`) | `pnpm --filter @wafflefinance/frontend test` and `pnpm --filter @wafflefinance/frontend lint` |
| Anything cross-package | `pnpm build && pnpm test` from the repo root |
| `package.json` scripts or workspace layout | `pnpm validate:commands && pnpm validate:manifests` |

Tests in one package do **not** validate another package's runtime contract.
The coordinator suite passing says nothing about the relayer; a green Hardhat
run says nothing about the Soroban contracts. Cross-package behaviour is only
covered by the e2e suite (`pnpm test:e2e`).

## Focused test runs

These examples target a single file or test name without running the whole
package suite. They complement — not replace — the suite commands above.

### TypeScript services (coordinator, relayer, resolver, frontend, e2e)

The `test` script for these packages is `vitest run`. Pass extra arguments
after `--` to scope the run:

```bash
# Run a single test file (coordinator example; substitute any service filter)
pnpm --filter @wafflefinance/coordinator exec vitest run src/services/order-service.test.ts

# Run only tests whose name matches a pattern (-t accepts a substring or regex)
pnpm --filter @wafflefinance/coordinator exec vitest run -t "recordSrcLock"

# Same pattern for the relayer or resolver
pnpm --filter @wafflefinance/relayer exec vitest run src/services/recovery-service.test.ts
pnpm --filter @wafflefinance/resolver exec vitest run -t "cursor"
```

> These run the same `vitest run` that the `test` script uses — focused runs
> do not bypass or replace the suite.

### Solidity contracts (Hardhat)

```bash
# Run a single test file
pnpm --filter @wafflefinance/contracts exec hardhat test test/HTLCEscrow.test.ts

# Filter by test name with --grep (substring or regex)
pnpm --filter @wafflefinance/contracts exec hardhat test --grep "claim with valid preimage"
```

> Build step: `pnpm --filter @wafflefinance/contracts build` (or
> `pnpm --filter @wafflefinance/contracts compile`) must have run first so
> Hardhat finds the compiled artifacts.

### Soroban contracts (Cargo)

```bash
# Run a single test function
cd soroban && cargo test test_claim_with_valid_preimage

# Run all tests in a module
cd soroban && cargo test htlc::

# Show stdout for a single test
cd soroban && cargo test test_refund_after_timelock -- --nocapture
```

> Soroban contracts are a Cargo workspace outside the pnpm workspace; no
> `pnpm` command reaches them. Run all commands from the `soroban/` directory.

#### Repeatable Soroban CI workflow (issue #1038)

CI (`.github/workflows/soroban-contracts.yml`) pins the Rust toolchain, the
`wasm32-unknown-unknown` target, and the Stellar CLI so contract checks do not
depend on a contributor's local setup. The pinned versions are declared in the
workflow's `env` block (and mirrored in the dev container); check that file for
the current values before running locally. The exact local equivalent is:

```bash
# 1. Install and select the pinned Rust toolchain and wasm target
rustup toolchain install <pinned-rust-version> --profile minimal
rustup target add wasm32-unknown-unknown --toolchain <pinned-rust-version>
rustup override set <pinned-rust-version>

# 2. Verify the Stellar CLI version matches CI
stellar --version   # must match the pinned stellar-cli version in the workflow

# 3. Formatting check
cd soroban && cargo fmt --all -- --check

# 4. Tests (locked to Cargo.lock)
cd soroban && cargo test --workspace --locked

# 5. Release wasm build
cd soroban && cargo build --workspace --target wasm32-unknown-unknown --release --locked
```

CI logs print the resolved `rustc --version`, `cargo --version`, and
`stellar --version` so every run records the toolchain used.

**Cache troubleshooting.** If builds or tests behave unexpectedly (stale
artifacts, dependency resolution errors, or a cache restored from a different
toolchain), clear the local and CI caches and retry:

```bash
# Local: clear the Cargo registry/git caches and the Soroban build output
rm -rf ~/.cargo/registry ~/.cargo/git soroban/target

# Then re-run the workflow steps above
```

In CI, bump the cache key in `.github/workflows/soroban-contracts.yml` (the
`actions/cache` key includes the pinned Rust version and `Cargo.lock` hash) to
force a fresh cache entry.
=======

### SDK — prerequisite build step

Services that import `@wafflefinance/sdk` from its compiled output
(coordinator, relayer, resolver) require the SDK to be built before tests run:

```bash
pnpm --filter @wafflefinance/sdk build   # build once before running service tests
```

The frontend and e2e suite alias SDK source directly and do **not** need a
prior SDK build step.

## Root aggregate commands

Run from the repository root. These fan out with `pnpm -r`, which visits every
workspace package **that defines the script** and silently skips the rest —
the tables below pin down exactly which packages participate in each.

| Command | What it does | Covers |
| --- | --- | --- |
| `pnpm build` | `pnpm -r build` | Every package except `e2e` (test-only, nothing to build) |
| `pnpm test` | `pnpm -r test` | Every package, including `e2e` |
| `pnpm test:e2e` | Cross-package end-to-end suite only | `e2e` |
| `pnpm test:recovery` | Deterministic local recovery exercise (failed destination leg → permissionless source refund), in-process, no wallets/RPC | `e2e` |
| `pnpm test:scripts` | Hermetic Node tests for the repo's validation/release scripts (`scripts/test/`) | Script unit suites (`ci-summary`, release-notes gates, smoke checker) |
| `pnpm lint` | `pnpm -r lint` | Every package that defines `lint` (`contracts` uses solhint, the rest eslint; `config` currently has no lint script) |
| `pnpm dev` | `pnpm -r dev` | Long-running dev servers (coordinator, relayer, resolver, dashboard, frontend) |
| `pnpm dev:preflight` | Verifies prerequisites (Node/pnpm versions, `.env`, `node_modules`, SDK `dist/`) and prints the deterministic startup order — starts nothing | Workspace readiness |
| `pnpm dev:up [-- --workflow <name>]` | Thin orchestration entry point: runs the preflight above, then spawns only the dependencies the requested workflow needs (`full`, `frontend`, `coordinator`, `contracts`) in order. Not a process manager; Ctrl-C stops everything it started | Local dev stack |
| `pnpm test:preflight` | Hermetic Node test for the dev-preflight check logic (synthetic workspaces, no service dependencies) | `scripts/test/dev-preflight.test.mjs` |
| `pnpm clean` | `pnpm -r clean` + removes root `node_modules` | Packages that define `clean` |
| `pnpm format` / `pnpm format:check` | Prettier write / check across the repo | All TS/TSX/JSON/MD files |
| `pnpm smoke:deployment` | Probes coordinator/relayer/resolver health after rollout, with redacted diagnostics | Local/stub or deployed service URLs |
| `pnpm test:smoke:deployment` | Runs the hermetic Node test for the deployment smoke checker | `scripts/test/deployment-health-smoke.test.mjs` |
| `pnpm validate:commands` | Enforces this command contract | All workspace manifests |
| `pnpm validate:manifests` | Validates names, versions, and export paths | All workspace manifests |
| `pnpm validate:deployments` | Validates `deployments.testnet.json` | Deployment records |
| `pnpm validate:release-artifacts` | Verifies built artifacts exist for every declared export path in publishable packages (`@wafflefinance/sdk`, `@wafflefinance/config`); requires `pnpm build` first | Shared package release readiness |
| `pnpm validate:release-notes` | Structural release-note format check across every `releases/vX.Y.Z.md` (all eight sections, risk level, validation table, SDK §6 taxonomy rules) | Release notes |
| `pnpm validate:sdk-release-notes` | SDK release-notes gate: fails when the changeset since the last release tag modifies `packages/sdk` source but the pending release note lacks a compliant §6 SDK changes section | SDK consumer impact |
| `pnpm validate:release-checks` | Verifies every command in the release-check manifest exists and that CI workflows still invoke the required local gates | Release gate manifest |
| `pnpm validate:versions` | Checks Node and pnpm version consistency across `.nvmrc`, `engines`, `packageManager`, CI workflows, and dev container | Platform tooling alignment |
| `pnpm validate:config-reference` | Regenerates the configuration reference from the typed schemas and fails if the committed output is stale (check mode) | Configuration documentation |
| `pnpm validate:release-checks` | Verifies every command in the release-check manifest exists and that CI workflows invoke the required local gates | Release gate manifest |
| `pnpm health:check` | Smoke-tests a locally running coordinator (`GET /health`) | Coordinator runtime |

`pnpm -r build` ordering is dependency-aware; `@wafflefinance/sdk` and
`@wafflefinance/config` build before the services that import them.

## Per-package contract

The "validates" notes state what a green run of the script actually tells
you, and nothing more.

### `@wafflefinance/contracts` — Solidity / Hardhat (Node driver)

| Script | Command | Validates |
| --- | --- | --- |
| `build` | `hardhat compile` (alias of `compile`) | Solidity sources compile; artifacts generated |
| `compile` | `hardhat compile` | Same as `build` (kept for Hardhat convention) |
| `test` | `hardhat test` | Contract behaviour on an in-process Hardhat EVM |
| `lint` | `solhint 'contracts/**/*.sol'` | Solidity style/security lint only |
| `coverage` | `hardhat coverage` | Test coverage report |
| `clean` | Removes artifacts and cache | — |

Deployment scripts (`deploy:*`, `validate:static`, `validate:live:sepolia`,
`validate:live:mainnet`, `verify`) are release tooling, not part of the
day-to-day contract; see [RELEASE_POLICY.md](../RELEASE_POLICY.md). Foundry
fuzz/invariant tests run via `scripts/verify-release-locally.{sh,ps1}`, not
via a package script.

Deployment validation is split into two explicit modes:

| Script | Network access | What it verifies | Required when |
| --- | --- | --- | --- |
| `validate:static` | **None** (offline) | Every committed `deployments.*.json` manifest: address shapes, chainId consistency, config amounts, bytecode-hash formats; compiled artifact presence | Before every deploy; suitable for pull-request CI |
| `validate:live:sepolia` / `validate:live:mainnet` | RPC required | On-chain chain ID, deployed bytecode presence and recorded-hash agreement, escrow→registry linkage, registry ownership | After deploying (or against a fork) — never in pull-request CI |

Live output labels each check `EXECUTED` or `NOT RUN`; a check that could not
run fails the stage, so a partial live pass cannot be mistaken for a complete
verification. Static output states plainly that live on-chain checks did not
run. The stage logic lives in `scripts/validate-deployment-core.ts` and is
unit-tested against a mocked RPC reader
(`pnpm --filter @wafflefinance/contracts test:validate`).

### `@wafflefinance/coordinator`, `@wafflefinance/relayer`, `@wafflefinance/resolver` — Node 22 services

These services share an identical script surface:

| Script | Command | Validates |
| --- | --- | --- |
| `build` | `tsc` | Type-checks and emits `dist/` |
| `test` | `vitest run` | Unit/integration tests for **this service only** |
| `test:watch` | `vitest` | Watch mode for local development |
| `lint` | `eslint src --ext .ts` | ESLint over the service's sources |
| `dev` | `tsx watch src/index.ts` | Local dev server with reload |
| `start` | `node dist/index.js` | Runs the built service (requires `build` first) |
| `clean` | Removes `dist/` | — |

`@wafflefinance/dashboard` (in `packages/`) follows the same surface, minus
`clean`.

Coordinator extras: `seed-demo` (demo data), `db:backup` / `db:restore`
(operational tooling), and Postgres-backed tests via
`TEST_WITH_POSTGRES=true pnpm --filter @wafflefinance/coordinator test`.

### `@wafflefinance/sdk`, `@wafflefinance/config` — shared TypeScript libraries

| Script | Command | Validates |
| --- | --- | --- |
| `build` | `tsc` | Type-checks and emits `dist/` consumed by every service |
| `test` | `vitest run` | Library unit tests |
| `test:watch` | `vitest` | Watch mode |
| `lint` (sdk only) | `eslint src --ext .ts` | ESLint over sources |
| `typecheck:consumer:src` | `tsc --noEmit -p tsconfig.consumer-src.json` | Every documented public SDK subpath type-checks via source alias (frontend/e2e consumption mode) |
| `typecheck:consumer:dist` | `tsc --noEmit -p tsconfig.consumer-dist.json` | Every documented public SDK subpath type-checks against built `dist/` (service consumption mode); **requires `build` first** |
| `typecheck:consumers` | Runs both consumer checks in sequence | Both consumption modes pass; deep internal imports are blocked |
| `clean` | Removes `dist/` | — |

**SDK consumer typecheck** validates two separate consumption modes:

```bash
# After building the SDK:
pnpm --filter @wafflefinance/sdk typecheck:consumers
```

Run this after any change to the SDK's public API surface or its `tsconfig.json`.
Both checks must pass before a release; failing `typecheck:consumer:dist`
indicates a type regression in the built package that would break service imports.
Failing `typecheck:consumer:src` indicates a regression for frontend/e2e source-alias
imports. The deep-import fixture (`consumer-fixtures/deep-import.consumer.ts`)
is expected to produce a type error — the CI check inverts its exit code.

SDK extras: `build:analyze` reports bundle size; `verify:subpaths` confirms
every declared export path exists in `dist/`. Build the SDK before working
on any package that imports it (`pnpm --filter @wafflefinance/sdk build`).

### `@wafflefinance/test-utils` — source-only shared test helpers

| Script | Command | Validates |
| --- | --- | --- |
| `typecheck` | `tsc --noEmit` | The helper sources compile |

`@wafflefinance/test-utils` (`packages/test-utils/`) intentionally defines no
build, test, or lint scripts: it ships no `dist/` output and is consumed as
TypeScript source (`./src/fake-clock.ts`, `./src/isolation.ts`) by the
service test suites that depend on it. Its helpers are validated by the
packages whose tests import them; `typecheck` is its only own check.

### `@wafflefinance/frontend` — browser app (Vite + React)

| Script | Command | Validates |
| --- | --- | --- |
| `build` | `tsc && vite build` | Type-check plus production bundle |
| `test` | `vitest run` | Component/unit tests (jsdom, not a real browser) |
| `lint` | `eslint . --ext ts,tsx … --max-warnings 0` | Strictest lint in the repo — warnings fail |
| `dev` | `vite` | Local dev server |
| `preview` | `vite preview` | Serves the production build locally |
| `clean` | Removes `dist/` | — |

### `@wafflefinance/e2e` — cross-package end-to-end suite

| Script | Command | Validates |
| --- | --- | --- |
| `test` | `vitest run` | Cross-package flows against running services |
| `test:smoke` | `vitest run cross-chain.test.ts solana-settlement.test.ts solana-timeout-refund.test.ts lifecycle-cases.test.ts` | Deterministic local degraded-mode subset: timeout, duplicate-event (double-claim/refund idempotency), and recovery/backstop-refund cases — no wallets or RPC endpoints |
| `test:devnet` | `vitest run devnet.test.ts` | **Opt-in** live Solana devnet settlement + refund run (see below); skipped unless explicitly enabled |
| `test:watch` | `vitest` | Watch mode |
| `lint` | `eslint src --ext .ts` | ESLint over the test sources |

`e2e` intentionally has **no `build` script** — it is executed by vitest
directly and produces no artifacts. This is the one sanctioned gap in the
`pnpm -r build` fan-out.

**No-network default:** `pnpm test`, `pnpm test:e2e`, and
`pnpm --filter @wafflefinance/e2e test:smoke` make **no network calls** and
require **no funded wallets**. The devnet suite is excluded from the default
run and is skipped unless the opt-in variables below are set, so local and CI
test commands stay hermetic.

#### Opt-in Solana devnet settlement run

`e2e/devnet.test.ts` exercises the deployed Anchor program, a live devnet RPC,
and the transaction builders end to end: it creates a disposable order,
settles it, records the transaction signatures, and reports the final order
state. It is intended for scheduled or manually triggered runs, not for every
pull request.

Enable it explicitly with all of the following environment variables:

| Variable | Purpose |
| --- | --- |
| `E2E_DEVNET=1` | Explicit opt-in gate; without it the suite is skipped |
| `SOLANA_RPC_URL` | Devnet RPC endpoint; must target devnet (e.g. `https://api.devnet.solana.com`) |
| `SOLANA_PAYER_KEYPAIR` | Path to a funded devnet keypair (or its JSON secret); never logged |
| `SOLANA_PROGRAM_ID` | Deployed Anchor program id on devnet |

The suite validates that every RPC and wallet input targets **devnet only**
and aborts before sending any transaction if a mainnet endpoint or keypair is
detected. Signatures are recorded in the test output; key material is never
logged.

```bash
E2E_DEVNET=1 \
SOLANA_RPC_URL=https://api.devnet.solana.com \
SOLANA_PAYER_KEYPAIR=~/.config/solana/devnet.json \
SOLANA_PROGRAM_ID=<deployed-program-id> \
pnpm --filter @wafflefinance/e2e test:devnet
```

**Cleanup and timeout guidance:**

- Each run creates a **disposable** order; the suite attempts to refund or
  close it on teardown so no funds are left locked.
- If a run is interrupted (Ctrl-C, CI timeout, RPC outage), the order may be
  left open. Re-run the suite with the same `SOLANA_PAYER_KEYPAIR` to let the
  refund path complete, or refund the order manually using the recorded
  signature and order id.
- The suite enforces a per-test timeout (default 120s, override with
  `E2E_DEVNET_TIMEOUT_MS`). Devnet RPC can be slow or rate-limited; a timeout
  is reported as a failure with the last known order state rather than a hang.
- Use a dedicated, low-balance devnet wallet for these runs — never a mainnet
  keypair.
=======

### `soroban/` — Rust / Soroban contracts (outside the pnpm workspace)

The Soroban contracts are a Cargo workspace, not a pnpm package, so **no
`pnpm` command reaches them**. Their entry points are:

| Command (from `soroban/`) | Validates |
| --- | --- |
| `stellar contract build` (or `cargo build --release --target wasm32-unknown-unknown`) | Contracts compile to wasm |
| `cargo test` | Contract unit tests on the Soroban host |

See [soroban/README.md](../soroban/README.md) for deployment and
TypeScript-bindings generation.

## Smoke tests

- **Degraded-mode local smoke (no wallets, no RPC):**
  `pnpm --filter @wafflefinance/e2e test:smoke` runs the fast deterministic
  subset (timeout, duplicate-event, and recovery/backstop cases). It exits
  non-zero and names the failing case on any scenario failure. Run this
  before changing recovery or listener code.
- **Opt-in Solana devnet settlement (live RPC + funded devnet wallet):**
  `pnpm --filter @wafflefinance/e2e test:devnet` runs the gated devnet suite
  (`e2e/devnet.test.ts`) only when `E2E_DEVNET=1` and the devnet RPC, payer
  keypair, and program id variables are set. It is skipped by default, so
  `pnpm test` and `pnpm test:e2e` remain network-free and wallet-free. See the
  `@wafflefinance/e2e` section above for the variable list and cleanup/timeout
  guidance.
- **Coordinator:** start it (`pnpm coordinator:dev`), then `pnpm health:check`
  hits `GET /health` on port 3001.
- **Frontend:** `pnpm frontend:build && pnpm frontend:preview` serves the real
  production bundle.
- **Release:** `scripts/verify-release-locally.sh` (or `.ps1` on Windows) runs
  the full pre-release verification: Hardhat + Foundry compile/test parity,
  SDK build/export checks, and checksums. The authoritative list of required
  release checks lives in the release-check manifest
  ([`scripts/release-checks.json`](../scripts/release-checks.json)); do not
  duplicate it here. `pnpm validate:release-checks` fails if a manifest
  command is missing or a CI workflow stops invoking a required local gate.
  Network-dependent checks are marked conditional in the manifest and report
  when they are skipped.
- **Configuration:** the runtime configuration reference
  ([`docs/CONFIG_REFERENCE.md`](./CONFIG_REFERENCE.md)) is generated from the
  typed schemas in `packages/config` and package-local parsers. Regenerate it
  with `pnpm generate:config-reference`; `pnpm validate:config-reference`
  fails when the committed output drifts from the schemas.

## How CI enforces this

`.github/workflows/command-contract.yml` runs on every push and pull request.
It executes `node scripts/validate-commands.mjs`, which:

1. Resolves the workspace package list from the root `package.json`.
2. Fails if any package is missing a script required by this contract, or if
   a required script no longer invokes the tool the contract documents (e.g.
   a `test` script that stops running `vitest run` / `hardhat test`).
3. Fails if a workspace package exists that the contract doesn't cover, so
   new packages must be added to the contract deliberately.
4. Verifies every `pnpm --filter <pkg> <script>` shortcut in the root
   `package.json` resolves to a script that actually exists in the target
   package.

The checker is a dependency-free Node script — CI needs no `pnpm install`,
and you can run it locally the same way.

Related but separate: `pnpm validate:manifests` checks manifest names,
versions, and export paths. Note it verifies built artifacts referenced by
`exports`, so it needs `pnpm --filter @wafflefinance/sdk build` (or a full
`pnpm build`) to have run first.

---

## CI vs local — which checks run where

Use this table to understand what a green PR actually proves and what you
still need to verify locally before opening one.

| Check | Command | When it runs | Workflow / job |
|---|---|---|---|
| Command contract (scripts match docs) | `pnpm validate:commands` | Every push + PR | [`command-contract.yml`](../.github/workflows/command-contract.yml) → `validate` |
| Repository contract validators | `pnpm validate` | Every push + PR | [`validate.yml`](../.github/workflows/validate.yml) → `validate` |
| **E2E recovery exercise (permissionless refund)** | `pnpm test:recovery` | Every push + PR | [`validate.yml`](../.github/workflows/validate.yml) → `recovery-exercise` |
| Foundry fuzz + invariant tests | `cd contracts && forge test` | Push/PR to `contracts/**` | [`foundry-contracts.yml`](../.github/workflows/foundry-contracts.yml) → `foundry` |
| Soroban format + cargo test + wasm build | `cd soroban && cargo fmt --all -- --check && cargo test --workspace --locked && cargo build --workspace --target wasm32-unknown-unknown --release --locked` | Push/PR to `soroban/**` | [`soroban-contracts.yml`](../.github/workflows/soroban-contracts.yml) → `test` |
| Frontend Vitest (testnet + mainnet legs) | `pnpm --filter @wafflefinance/frontend test` | Push/PR to `frontend/**`, `packages/sdk/**`, `packages/config/**` | [`frontend.yml`](../.github/workflows/frontend.yml) → `vitest` |
| Frontend TypeScript type-check | `pnpm --filter @wafflefinance/frontend build` | Same path filter as above | [`frontend.yml`](../.github/workflows/frontend.yml) → `typecheck` |
| Frontend ESLint | `pnpm --filter @wafflefinance/frontend lint` | Same path filter as above | [`frontend.yml`](../.github/workflows/frontend.yml) → `lint` |
| Dependency CVE + licence scan | — (GitHub action, no local equivalent) | PRs touching `pnpm-lock.yaml` or any `package.json` | [`dep-review.yml`](../.github/workflows/dep-review.yml) → `dependency-review` |
| Cross-package dep-version alignment | `pnpm validate:deps` | Same path filter as dep-review | [`dep-review.yml`](../.github/workflows/dep-review.yml) → `validate-deps` |
| **Coordinator tests** | `pnpm --filter @wafflefinance/coordinator test` | **Local only — no CI job** | — |
| **Relayer tests** | `pnpm --filter @wafflefinance/relayer test` | **Local only — no CI job** | — |
| **Resolver tests** | `pnpm --filter @wafflefinance/resolver test` | **Local only — no CI job** | — |
| **SDK build + tests** | `pnpm --filter @wafflefinance/sdk build && pnpm --filter @wafflefinance/sdk test` | **Local only — no CI job** | — |
| **Hardhat contract tests** (Node driver) | `pnpm --filter @wafflefinance/contracts test` | **Local only — no CI job** | — |
| **Deployment manifest validation** | `pnpm validate:deployments` | **Local only — no CI job** | — |
| **Doc-drift + stale links** | `pnpm validate:docs` | Part of `pnpm validate` in CI (Repository Validation → `validate`) | [`validate.yml`](../.github/workflows/validate.yml) → `validate` |
| **Config reference drift** | `pnpm validate:config-reference` | **Local only — no CI job** | — |
| **Release-check manifest** | `pnpm validate:release-checks` | **Local only — no CI job** | — |
| **Release verification** | `scripts/verify-release-locally.sh` (gates defined by [`scripts/release-checks.json`](../scripts/release-checks.json)) | **Local only — no CI job** | — |
| **E2E cross-chain suite** | `pnpm test:e2e` | **Local only — no CI job** | — |
| **E2E Solana devnet settlement (opt-in)** | `E2E_DEVNET=1 pnpm --filter @wafflefinance/e2e test:devnet` | **Manual / scheduled only — no CI job** | — |

**Key takeaways:**

- CI runs the command contract, the repository-contract validators plus the
  deterministic E2E recovery exercise (Repository Validation workflow),
  Foundry/Soroban contract tests, the frontend suite, and dependency review.
  Everything else is local only.
- A green PR does **not** mean coordinator, relayer, resolver, or SDK tests
  passed — you must run those locally before opening a PR if you touched
  those packages.
- Path filters mean CI is skipped entirely for a PR that only touches
  `coordinator/` or `relayer/` — those packages have no dedicated CI job.
- `pnpm validate:deployments`, `pnpm validate:config-reference`,
  `pnpm validate:release-notes`, `pnpm validate:sdk-release-notes`, and
  `pnpm validate:release-checks` must be run manually; they catch deployment,
  configuration-reference, and release-gate drift CI does not detect.
- Every workflow also runs an informational `ci-summary` job after all check
  results are known. It lists each check with its result, links to the
  failing logs, and states skip reasons — it never converts a failed required
  check into a green run.
