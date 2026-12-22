# Release Notes Process

> **Last updated:** 2026-09-23
> **Maintainer:** Release engineer
> **Related docs:** [RELEASE_POLICY.md](../RELEASE_POLICY.md), [.github/RELEASE_CHECKLIST.md](../.github/RELEASE_CHECKLIST.md), [.github/RELEASE_PROCESS.md](../.github/RELEASE_PROCESS.md), [.github/RELEASE_NOTES_TEMPLATE.md](../.github/RELEASE_NOTES_TEMPLATE.md), [docs/MAINTENANCE_CALENDAR.md](MAINTENANCE_CALENDAR.md)

Every release of WaffleFinance must be accompanied by clear, usable notes that
summarize what changed, what risk was introduced or reduced, and what validation
was performed. This document defines how to produce those notes, what categories
to cover, and what the notes must contain so that operations and support teams
can consume them without reading raw diffs.

---

## Table of Contents

- [Who writes release notes](#who-writes-release-notes)
- [When to write release notes](#when-to-write-release-notes)
- [How to write release notes](#how-to-write-release-notes)
- [Required categories](#required-categories)
- [Risk classification](#risk-classification)
- [Validation record](#validation-record)
- [Cross-package dependency changes](#cross-package-dependency-changes)
- [Deployment and rollback consequences](#deployment-and-rollback-consequences)
- [Known limitations](#known-limitations)
- [Release notes workflow](#release-notes-workflow)
- [Updating CHANGES.md](#updating-changesmd)

---

## Who writes release notes

The **release engineer** (the person who creates the release tag) owns the
release notes. For patch releases, the release engineer writes notes alone.
For minor and major releases, at least one additional reviewer must approve
the notes before the tag is pushed.

If a release touches a service you did not implement, coordinate with the
service owner to confirm the notes accurately describe the change.

---

## When to write release notes

| Release type | When to write | Reviewer required |
|---|---|---|
| Patch (1.0.X) — bug fixes, docs | Before pushing the tag | No (but recommended) |
| Minor (1.X.0) — new features | Before pushing the tag | Yes (1 reviewer) |
| Major (X.0.0) — breaking changes | At least 24h before pushing the tag | Yes (2 reviewers) |
| Emergency / hotfix | After the hotfix tag, within 4h | No (document promptly) |

Do not push a release tag without draft notes at minimum. Notes may be refined
after tagging but must be complete before the release is announced.

---

## How to write release notes

1. Copy `.github/RELEASE_NOTES_TEMPLATE.md` to a new file named
   `releases/v<version>.md` (create the `releases/` directory at the repo root
   if it does not exist).
2. Fill in every required section. Mark sections as `None` if there is nothing to
   report in that category — do not delete empty sections.
3. Open a PR with the release notes file. The PR title should be:
   `chore: release notes for v<version>`
4. Get the required reviews (see table above).
5. Merge the notes PR **before** pushing the release tag.
6. After the release tag CI passes, update `CHANGES.md` at the repo root with
   a one-line summary entry (see [Updating CHANGES.md](#updating-changesmd)).

---

## Required categories

Every release note must cover all eight categories. If a category has no
entries for this release, write `None` rather than omitting the section.

### 1. Protocol changes (contracts, Soroban, Solana Anchor)

Changes to any on-chain contract: new functions, changed parameters, events,
or invariants. This category has the highest risk — any protocol change affects
deployed state.

Required fields per change:
- Which contract and chain (e.g. `HTLCEscrow.sol` on Ethereum, Soroban HTLC)
- What changed (function signature, parameter, event, storage layout)
- Whether the change is backward-compatible with existing on-chain orders
- Whether a migration or redeploy is required

### 2. Coordinator changes

Changes to the coordinator service: API routes, database schema, listener
behavior, reconciliation logic, secret storage, health/readiness checks.

Required fields per change:
- Endpoint or component affected
- Whether the change requires a database migration (list migration file name)
- Whether the change requires a coordinator restart to take effect
- Whether the API shape changed (new fields, renamed fields, removed fields)

### 3. Relayer changes

Changes to the relayer service: settlement logic, ABI paths, refund watchdog,
safety deposit calculation, logging.

Required fields per change:
- Component affected
- Whether the change affects settlement (escrow creation, claim, refund)
- Whether a relayer restart is required

### 4. Resolver changes

Changes to the resolver service: listener behavior, registry interaction,
supervision, health/metrics endpoints.

### 5. Frontend changes

Changes to the dApp: new routes, UI behavior, wallet integration, SSE
integration, feature flag changes.

Required fields per change:
- Page or component affected
- Whether any feature flag (`VITE_MAINNET_ENABLED`, `VITE_ENABLE_MOCK_DATA`) changed

### 6. SDK changes (`@wafflefinance/sdk`)

Changes to the shared SDK: new exports, changed types, removed exports,
new chain client methods. The SDK stability tiers (stable / transport-specific
/ internal) determine the impact of each change.

**Change taxonomy (required per row).** Classify every SDK change into exactly
one class. The taxonomy is behavior-centric because SDK consumers cannot infer
migration impact from the version number alone — an additive export and a
change to retry/error/transaction-preparation behavior can both ship as the
same bump. The class states what the change does to a consumer and maps onto
the versioning policy in [RELEASE_POLICY.md](../RELEASE_POLICY.md):

| Class | Consumer impact | Version bump (per SemVer policy) | Migration guidance |
|---|---|---|---|
| `additive` | New export/subpath/option/capability; existing call sites compile and behave identically | MINOR (PATCH for internal-surface additions) | not required |
| `behavior-changing` | Compiles unchanged but runtime behavior differs: retry/backoff timing, error classes/codes, transaction preparation (gas, ordering, preflight validation), defaults, polling cadence, event payloads | PATCH for fixes restoring documented behavior; MINOR for deliberate changes | **required** |
| `breaking` | Existing code fails to compile or must change: removed/renamed export, changed signature, narrowed input, removed subpath | MAJOR | **required**, with before/after snippet |
| `internal` | Behind no public export (`internal` stability tier) | any | not required |

Required fields per change:

- Export path affected (e.g. `@wafflefinance/sdk/ethereum`)
- Change class per the taxonomy above (`additive` / `behavior-changing` /
  `breaking` / `internal`)
- Behavior — one sentence stating what changes for a consumer at runtime,
  including "nothing" for `additive`
- Migration guidance — required for `behavior-changing` and `breaking` rows
  (before/after API or behavior, and what consumers must re-verify)
- Runtime compatibility — required whenever §6 is not `None`: Node engine
  floor, ESM-only constraint, chain-SDK dependency ranges (`viem`,
  `@stellar/stellar-sdk`, `@solana/web3.js`) the release assumes, and any
  subpath entry-cost change

Worked examples for each class — additive, behavior-changing, and breaking —
live in
[`packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md`](../packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md),
which also defines the per-PR entry format that feeds this section.

**Gate:** release preparation cannot omit this section when the release
contains SDK changes. `pnpm validate:sdk-release-notes`
(`scripts/check-sdk-release-notes.mjs`) compares the git changeset since the
last release tag against `packages/sdk/` and fails when SDK source changed but
no pending `releases/vX.Y.Z.md` carries a compliant §6 (non-`None`, classified
rows with migration guidance and runtime compatibility). Markdown-only
changes under `packages/sdk` (README, templates, examples prose) do not
require an SDK consumer-impact section, but may still be recorded as
`internal` entries.

### 7. Dependency changes

Significant upgrades to external dependencies, particularly
audit-critical packages (`@solana/web3.js`, `@stellar/stellar-sdk`,
`viem`, `ethers`, `@openzeppelin/contracts`) and security patches.

Required fields per change:
- Package name and version range (from → to)
- Reason for the upgrade (security advisory, feature requirement, deprecation)
- CVE ID if applicable

### 8. Docs and operational changes

Changes to runbooks, deployment procedures, environment configuration (`env.example`),
CI workflows, or release process.

Required fields per change:
- File(s) affected
- Why the change was made (e.g. correcting drift, adding a new runbook)

---

## Risk classification

Every release note must include a **risk summary** that classifies the overall
release risk and lists any individual high-risk changes.

### Risk levels

| Level | Definition |
|---|---|
| **LOW** | Bug fixes, docs updates, dependency patches for non-critical packages. No on-chain changes. Rollback is a process restart. |
| **MEDIUM** | New features with database migrations, new API routes, SDK minor version bump, dependency upgrade for an audit-critical package. Rollback requires a DB restore or API version rollback. |
| **HIGH** | Protocol changes (contract redeployment or upgrade), breaking SDK changes, mainnet-gated flag changes, security patches for critical vulnerabilities. Rollback may require coordinating on-chain state. |

### When to escalate risk

Any release that includes a change in categories 1–3 (protocol, coordinator schema,
or settlement logic) is at least **MEDIUM** risk, even if the individual changes
are small.

Any release that requires a contract redeployment, changes the HTLC settlement
rule, or modifies `SECRET_STORAGE_KEY` handling is always **HIGH** risk.

---

## Validation record

Every release note must include a validation record that states, for each
changed component:

- Whether the full test suite passed (`pnpm test`)
- Whether the local verification script passed (`./scripts/verify-release-locally.sh`)
- Whether a mainnet-fork test was run (required for any relayer or contract change)
- Whether a devnet smoke test was run (required for any Soroban or Solana change)
- Any checks that were **not** run, with the reason

This is not aspirational — if a check was not run, say so. Operators and support
teams need to know the actual coverage, not the ideal coverage.

Example validation record:

```markdown
## Validation

| Check | Status | Notes |
|---|---|---|
| `pnpm test` (all packages) | ✅ Passed | |
| `./scripts/verify-release-locally.sh` | ✅ Passed | Artifact checksums in PR |
| Hardhat contract tests | ✅ Passed | 15/15 passing |
| Foundry invariant tests | ✅ Passed | |
| Mainnet-fork tests | ✅ Passed | Ran against Sepolia fork |
| Soroban devnet smoke test | ⏭ Skipped | No Soroban changes in this release |
| Solana devnet E2E | ⏭ Skipped | Solana not touched |
| TypeScript type checks | ✅ Passed | All packages clean |
```

---

## Cross-package dependency changes

When a release changes how packages depend on each other (e.g. coordinator
depends on a new SDK export, frontend requires a new coordinator API field),
document this explicitly in the release notes.

Required information:
- Which packages have a new or changed dependency
- Whether the dependency requires a version bump in `package.json`
- Whether both the producer and the consumer of the change are included in this release
- Whether any dependent service (relayer, resolver, frontend) must be
  restarted or rebuilt as a result

**Version synchronization rule:** Per [RELEASE_POLICY.md](../RELEASE_POLICY.md),
all published packages must be released together with the same version number.
The release notes must confirm this or explicitly document any exception.

---

## Deployment and rollback consequences

For any release with MEDIUM or HIGH risk, include an explicit deployment and
rollback section that answers:

1. **In what order must services be deployed?** (See service dependency order
   in [docs/OPERATIONS.md](OPERATIONS.md#service-dependencies).)
2. **Is there a database migration?** If yes: name the migration file, state
   whether it is backward-compatible (can the old code still run against the
   new schema?), and reference the backup procedure in
   [coordinator/docs/backup-restore.md](../coordinator/docs/backup-restore.md).
3. **Can the deployment be paused mid-way?** Describe any state where a partial
   deployment leaves the system in an inconsistent state.
4. **What is the rollback path if the deployment fails?** Reference
   [docs/DEPLOYMENT_ROLLBACK_RUNBOOK.md](DEPLOYMENT_ROLLBACK_RUNBOOK.md) §6
   and add any release-specific steps.
5. **Are there any in-flight orders that could be affected?** If the coordinator
   or relayer changes settlement logic, describe how existing orders are handled.

---

## Known limitations

Document any known limitations or deferred issues in the release notes. This
prevents support escalations from users who discover a known behavior.

Examples:
- "Solana listener starts in simulation mode if `SOLANA_HTLC_PROGRAM` is unset"
- "`SECRET_STORAGE_KEY` defaults to unencrypted if not set (TD-041 — open)"
- "Relayer safety deposit uses hardcoded ETH/USD = $3500 (TD-052 — open)"

Reference the technical debt entry (`TD-XXX`) if the limitation is tracked
in `docs/TECHNICAL_DEBT.md`.

---

## Release notes workflow

```
1. Engineer opens a PR with the version bump (pnpm version X.Y.Z -ws)
   └─ PR description includes draft notes or a link to the notes file

2. Release engineer copies .github/RELEASE_NOTES_TEMPLATE.md
   → releases/vX.Y.Z.md

3. Release engineer fills in all required sections

3a. **Run the format check** before opening the notes PR:

   ```bash
   node scripts/check-release-notes.mjs releases/vX.Y.Z.md
   ```

   This validates all eight required sections, the risk level, the validation
   table, the rollback plan, and the SDK §6 taxonomy rules (change-class
   cells, migration guidance, runtime compatibility) without parsing prose.
   A violation fails the check and prints the specific rule that was not met.

   For a release that only touches coordinator or config internals (no changes
   to relayer, resolver, or frontend), pass `--internal-only` to skip sections
   3–5:

   ```bash
   node scripts/check-release-notes.mjs releases/vX.Y.Z.md --internal-only
   ```

   To validate every file in `releases/` at once (useful before tagging):

   ```bash
   pnpm validate:release-notes
   ```

   **SDK change gate.** Independently of the format check above, run the SDK
   release-notes gate before preparing a release that touched the SDK:

   ```bash
   pnpm validate:sdk-release-notes
   ```

   It fails when the git changeset since the last release tag modified
   `packages/sdk` source but no pending release note carries a compliant §6
   SDK changes section (classified rows plus migration guidance and runtime
   compatibility). This is the check that makes "a release containing SDK
   changes cannot omit the required change summary" mechanical rather than a
   promise. Release preparation (`scripts/prepare-release.mjs`) runs it after
   the version bump, before tests and builds.

   The check **does not require fixed wording** — it only requires that
   template placeholder comments (`<!-- ... -->`) are replaced with real
   content and that required headings are present. Prose style is unconstrained.

4. PR reviewed (1 reviewer for minor, 2 for major)
   └─ Reviewers confirm: accuracy of changes, risk level, validation record,
      deployment/rollback guidance

5. Notes PR merged

6. Release tag pushed: git tag -a vX.Y.Z -m "Release vX.Y.Z"
   └─ Tag message should link to or quote the risk summary from notes

7. Verify CI artifacts:
   - Contract artifacts checksum
   - SDK build checksum
   - Release verification report

8. Update CHANGES.md with one-line summary (see below)

9. Announce release per RELEASE_POLICY.md §Post-Release
```

---

## Updating CHANGES.md

After every release, add a one-line entry to the top of `CHANGES.md` in the
format:

```markdown
## vX.Y.Z — YYYY-MM-DD

[One sentence summary of what the release contains and its overall risk level.]

See [releases/vX.Y.Z.md](releases/vX.Y.Z.md) for full release notes.
```

Keep `CHANGES.md` as a running index. Full notes live in `releases/`. This
keeps the changelog scannable and the detailed notes navigable.

---

## Release note format check

`scripts/check-release-notes.mjs` validates the structural completeness of a
release note file.  It checks for required headings, a filled risk level, a
non-placeholder validation table, and a rollback plan.

### What passes without fixed wording

The check is structural — it does not require specific phrases, checkbox syntax,
or any particular prose style.  Valid notes only need to:

- Replace every `<!-- … -->` template placeholder with real content, or change
  the section to `None`.
- Include the eight change-category sections.
- Set `**Overall risk level:**` to `LOW`, `MEDIUM`, or `HIGH`.
- Include `## Validation`, `## Rollback plan`, and `## Known limitations`.
- When §6 SDK changes is not `None`, classify every table row with the SDK
  change taxonomy (`additive` / `behavior-changing` / `breaking` /
  `internal`), and include filled **Migration guidance** and **Runtime
  compatibility** subsections (rules P3/P4 below).

### Internal-only change exception

If a release contains **only** changes to coordinator internals, config, or
documentation — with no changes to relayer, resolver, or frontend — the
release engineer may pass `--internal-only` when running the check.  This
skips the requirement for sections 3 (Relayer), 4 (Resolver), and 5 (Frontend).
All other checks still run.

Acceptable internal-only changes:

- Database migration with no API shape change.
- Config schema addition where the new field has a safe default.
- Documentation-only PRs.
- SDK change classified `internal` in the taxonomy (no public-export
  surface touched). An SDK change classified `additive`,
  `behavior-changing`, or `breaking` still requires the §6 SDK section
  regardless of the version-bump size.

The release engineer must confirm the scope is genuinely internal and note it in
the release notes' Known limitations section if the release omits any service.

### Integrating into release preparation

Add the format check to the notes-PR CI step once a CI workflow exists.  Until
then, run it locally as step 3a in the release notes workflow above.

```bash
# Check a specific file
node scripts/check-release-notes.mjs releases/v1.2.3.md

# Check all files (pre-tag sweep)
pnpm validate:release-notes
```
