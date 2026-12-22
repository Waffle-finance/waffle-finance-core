# SDK Release Note Entry Template

> Use this when a PR changes anything under `packages/sdk` (source,
> exports map, dependencies, or build shape). Copy the block below into the
> PR description — and into `releases/vX.Y.Z.md` §6 "SDK changes" when the
> release notes are drafted (see
> [docs/RELEASE_NOTES_PROCESS.md](../../docs/RELEASE_NOTES_PROCESS.md)).
> This keeps a single, consistent per-change record the release engineer can
> fold directly into the full release notes, and it is the input that
> `pnpm validate:sdk-release-notes` audits.

## Change taxonomy

Every SDK-facing change is classified into exactly one class. The classes are
deliberately behavior-centric: SDK consumers cannot infer migration impact
from the version number alone, because an additive export and a change to
retry/error/transaction-preparation behavior can both ship as the same bump.
The class therefore states what the change does to a consumer, and maps onto
the package versioning policy in [RELEASE_POLICY.md](../../RELEASE_POLICY.md):

| Class | Consumer impact | Version bump (per SemVer policy) | Migration guidance |
|---|---|---|---|
| `additive` | New export, subpath, option, or capability; existing call sites compile and behave identically | MINOR (or PATCH when purely internal-facing surface additions like fixtures) | not required — a one-line usage pointer is welcome |
| `behavior-changing` | Same call sites compile, but runtime behavior differs: retry/backoff timing, error classes/codes thrown, transaction preparation (gas, ordering, preflight validation), defaults, polling cadence, emitted event payloads | PATCH for bug fixes that restore documented behavior; MINOR for deliberate behavior changes | **required** — before/after behavior plus what a consumer must re-verify |
| `breaking` | Existing consumer code fails to compile or must change: removed/renamed export, changed type signature, narrowed accepted input, removed subpath export | MAJOR | **required** — before/after code snippet |
| `internal` | Confined to code behind no public export (`internal` stability tier); no effect on `stable` or `transport-specific` consumers | any — no consumer-facing note needed beyond this record | not required |

`behavior-changing` and `breaking` are always distinguishable at a glance:
both require the migration-guidance field, and `breaking` additionally
requires a before/after code snippet. A release engineer scanning entries for
risk classification never has to open the diff to tell them apart.

## Minimum entry fields

Every SDK-facing change must record:

| Field | Required | Notes |
|---|---|---|
| Export path | yes | e.g. `@wafflefinance/sdk/ethereum`; `internal` if not publicly exported |
| Change class | yes | one of `additive` / `behavior-changing` / `breaking` / `internal` (taxonomy above) |
| Stability tier | yes | `stable` / `transport-specific` / `internal` — per [README.md](./README.md) |
| Behavior | yes | one sentence stating what changes for a consumer at runtime — including "nothing" for `additive` |
| Migration guidance | `behavior-changing` and `breaking` | before/after usage or behavior; omit the field only for `additive`/`internal` |
| Runtime compatibility | yes for `additive`, `behavior-changing`, `breaking` | Node engine floor, ESM-only constraint, chain-SDK dependency ranges (`viem`, `@stellar/stellar-sdk`, `@solana/web3.js`) the change assumes, and any subpath entry-cost change |

## Entry format

```markdown
### SDK: <short title>

- **Export path:** `@wafflefinance/sdk/<subpath>`
- **Change class:** additive | behavior-changing | breaking | internal
- **Stability tier:** stable | transport-specific | internal
- **Behavior:** <one sentence — what changes for consumers at runtime>
- **Migration guidance:** <required for behavior-changing and breaking>
- **Runtime compatibility:** <Node >= X · ESM-only · viem/stellar-sdk/web3.js ranges · entry-cost note>
```

## Examples — one per class

### Example 1 — `additive`

```markdown
### SDK: expose `solana/rpc-provider` as a public subpath

- **Export path:** `@wafflefinance/sdk/solana/rpc-provider`
- **Change class:** additive
- **Stability tier:** transport-specific
- **Behavior:** No existing call site changes; consumers can now import the
  multi-endpoint failover provider directly instead of routing through the
  Solana adapter.
- **Runtime compatibility:** Node >= 22 · ESM-only · `@solana/web3.js` ^1.95 ·
  adds a new lazy subpath entry; no measurable entry-cost change for
  consumers that do not import it.
```

### Example 2 — `behavior-changing`

```markdown
### SDK: retry exhausted coordinator polls now throw CoordinatorNetworkError

- **Export path:** `@wafflefinance/sdk/coordinator`
- **Change class:** behavior-changing
- **Stability tier:** stable
- **Behavior:** Order-poll retries that previously swallowed network failures
  and returned the last cached snapshot now surface as
  `CoordinatorNetworkError` with `.retryable = true` after the final attempt.
- **Migration guidance:** Consumers that relied on never seeing an exception
  from `OrderSubscriber` should catch `CoordinatorNetworkError`, inspect
  `.retryable`, and decide between re-subscribing and showing a degraded UI.
  Retry cadence and backoff curve are unchanged.
- **Runtime compatibility:** Node >= 22 · ESM-only · dependency ranges
  unchanged (`viem` ^2.21) · no subpath entry-cost change.
```

### Example 3 — `breaking`

```markdown
### SDK: rename `getOrderStatus` to `fetchOrderStatus`

- **Export path:** `@wafflefinance/sdk/coordinator`
- **Change class:** breaking
- **Stability tier:** stable
- **Behavior:** `getOrderStatus` is removed, not aliased; consumer code that
  imports it fails to compile.
- **Migration guidance:**

  ```ts
  // before
  import { getOrderStatus } from '@wafflefinance/sdk/coordinator';
  const status = await getOrderStatus(client, publicId);

  // after
  import { fetchOrderStatus } from '@wafflefinance/sdk/coordinator';
  const status = await fetchOrderStatus(client, publicId);
  ```
- **Runtime compatibility:** Node >= 22 · ESM-only · dependency ranges
  unchanged · `coordinator` subpath entry cost unchanged.
```

This convention agrees with, and does not replace,
[docs/RELEASE_NOTES_PROCESS.md](../../docs/RELEASE_NOTES_PROCESS.md) §6 and
the [.github/RELEASE_NOTES_TEMPLATE.md](../../.github/RELEASE_NOTES_TEMPLATE.md)
SDK table — this document defines the per-PR entry that feeds that table.
Release preparation enforces the SDK section with
`pnpm validate:sdk-release-notes`: a release whose changeset touches
`packages/sdk` source cannot omit the §6 SDK summary.
