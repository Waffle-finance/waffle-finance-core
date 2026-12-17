# Contributing

Thank you for contributing!

## Steps

1. Fork the repo
2. Create a branch: `git checkout -b fix/my-change`
3. Commit and push
4. Open a Pull Request referencing the issue

## First-time contributor path

1. Set up the workspace and run the credential-free quickstart in
   [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#quickstart--no-credentials-required).
2. Run the **local recovery exercise** — five minutes, zero wallets, zero
   RPC endpoints, zero environment variables:

   ```bash
   pnpm test:recovery
   ```

   It walks a bridge order through lock, a failed destination leg, rejected
   invalid-preimage and premature-refund attempts, timelock expiry, and the
   final permissionless source refund — asserting that no coordinator
   authority is needed for on-chain recovery. Commands, expected state
   transitions, and troubleshooting output for every step live in
   [e2e/RECOVERY_EXERCISE.md](e2e/RECOVERY_EXERCISE.md).

3. Read [docs/CONTRIBUTOR_HANDBOOK.md](docs/CONTRIBUTOR_HANDBOOK.md) for
   package boundaries, the per-package validation checklist, and the
   cross-package couplings a single-package test run cannot reveal.
4. If your change adds support for a new chain or a new settlement surface,
   start from [docs/NEW_CHAIN_CHECKLIST.md](docs/NEW_CHAIN_CHECKLIST.md).

## Code Style

Follow existing conventions. Write tests for new features.
