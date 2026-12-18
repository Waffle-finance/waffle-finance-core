# Property-test seed reporting and reproduction

This document explains how to record, replay, and diagnose failures from property-based and fuzz tests across all three test layers: Rust/Soroban (`proptest`), Solidity/Foundry (`forge fuzz`/`forge invariant`), and TypeScript/Vitest (deterministic enumeration).

---

## Rust — Soroban (`proptest`)

**Location:** `soroban/contracts/htlc/src/prop_tests.rs`

### How proptest reports a failure

When a test fails, proptest automatically shrinks the input to a minimal counterexample and prints the reproduction instructions to stderr:

```
thread 'prop_tests::conservation_of_tokens' panicked at 'Test failed: ...
Seed for reproducing this test case: 0x<seed>

PROPTEST_SEED=0x<seed> cargo test conservation_of_tokens
```

### Reproduce a failure

```bash
# Replay with the recorded seed (proptest runs only the failing case):
PROPTEST_SEED=0x<seed> cargo test conservation_of_tokens -- --nocapture

# Reduce to 1 case for faster iteration:
PROPTEST_CASES=1 PROPTEST_SEED=0x<seed> cargo test conservation_of_tokens -- --nocapture
```

### Persistence

Proptest writes failing seeds to a `.proptest-regressions/` directory adjacent to the test source file. These files are **committed to the repository** so CI re-runs the failing cases automatically on every push.

### Record a regression

After fixing the bug, copy the minimised steps from the proptest failure message and add a named `#[test]` to `prop_tests.rs`:

```rust
#[test]
fn regression_conservation_of_tokens_<short_description>() {
    // paste the minimised action sequence here
    // assert the invariant at the end
}
```

---

## Solidity — Foundry fuzz and invariant tests

**Locations:**
- `contracts/test/foundry/PreimageFuzz.t.sol` — fuzz tests (`testFuzz_*`)
- `contracts/test/foundry/InvariantHTLCEscrow.t.sol` — stateful invariant (`invariant_*`)
- `contracts/foundry.toml` — `[fuzz] seed = "0x5eed"` pins the default seed for CI reproducibility

### How Foundry reports a failure

A fuzz failure prints the seed and the minimised counterexample:

```
[FAIL: reason] testFuzz_wrongLengthPreimage_reverts(bytes) (runs: 42, μ: 1234, ~: 1234)
  Counterexample: calldata=0x... args=(0x...)
  Seed: 0x<seed>
```

An invariant failure prints:

```
[FAIL: Invariant Violation: ...] invariant_balanceMatchesFundedOrdersAndWithdrawals()
  Seed: 0x<seed>
  Sequence:
    sender=... calldata=... args=(...)
    ...
```

### Reproduce a failure

```bash
cd contracts

# Fuzz test replay:
FOUNDRY_FUZZ_SEED=0x<seed> forge test --match-test testFuzz_wrongLengthPreimage_reverts

# Invariant test replay:
FOUNDRY_FUZZ_SEED=0x<seed> forge test --match-contract InvariantHTLCEscrowTest

# Increase verbosity to see the full sequence:
FOUNDRY_FUZZ_SEED=0x<seed> forge test --match-contract InvariantHTLCEscrowTest -vvv
```

### CI seed capture

The `foundry-contracts.yml` workflow runs `forge test` and uploads the full output as a CI artifact. The seed appears in that artifact. When CI fails, download the artifact and search for `Seed:`.

### Default pinned seed

`foundry.toml` sets `[fuzz] seed = "0x5eed"`. This means every CI and local run explores the same input space by default. Override it with `FOUNDRY_FUZZ_SEED` to explore new territory.

The `InvariantHTLCEscrow.t.sol` setUp also calls `vm.setEnv("FOUNDRY_FUZZ_SEED", ...)` with `FUZZ_SEED = 0x5eed` as a belt-and-suspenders measure.

### Record a regression

Add a `testStateful_<description>` concrete test to `InvariantHTLCEscrow.t.sol`:

```solidity
/// @notice Regression: <brief description of the bug>
function testStateful_regression_<description>() public {
    // paste the minimised sequence from forge's counterexample output
}
```

---

## TypeScript — Coordinator state-machine tests (deterministic enumeration)

**Location:** `coordinator/test/state-machine-property.test.ts`

### No random seed

These tests enumerate all relevant equivalence classes deterministically. There is no seed to record. A failing test name fully identifies the case.

### Reproduce a failure

```bash
# Run only this file in verbose mode:
pnpm --filter @wafflefinance/coordinator test --reporter=verbose --run state-machine-property

# Run a single case by name (quotes around the name):
pnpm --filter @wafflefinance/coordinator test --reporter=verbose --run \
  "terminal-state stability" "completed + src_lock"
```

### Record a regression

Add the minimised steps to the `"regression: minimised counterexamples"` describe block at the bottom of the file:

```typescript
it("regression: <short description>", async () => {
  const { svc } = await freshService();
  const order = await svc.announce(BASE_ORDER);
  // paste minimised steps
  expect((await svc.get(order.publicId))?.status).toBe("<expected>");
});
```

---

## CI artifact collection

| Layer | How seed is captured |
|---|---|
| Rust (proptest) | stdout/stderr log in the CI job; `.proptest-regressions/` committed to the repo |
| Solidity (forge) | `forge test` stdout uploaded as a CI artifact in `foundry-contracts.yml` |
| TypeScript (vitest) | Failing test name is deterministic; no seed artifact needed |

For Foundry CI, ensure the workflow uploads test output. Example step (already in `.github/workflows/foundry-contracts.yml` or add if missing):

```yaml
- name: Run Foundry tests
  run: cd contracts && forge test 2>&1 | tee forge-test-output.txt

- name: Upload Foundry test output
  if: failure()
  uses: actions/upload-artifact@v4
  with:
    name: forge-test-output
    path: contracts/forge-test-output.txt
```
