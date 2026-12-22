# Consumer-compat fixtures

Each file here exercises one or more related SDK entry points from the
perspective of an external consumer — i.e. importing from the package name
rather than from `../src/`.  They are type-checked by `npm run
typecheck:consumers` (which runs `tsc` against `tsconfig.consumer-src.json`
and `tsconfig.consumer-dist.json`) and exercised at runtime by the standard
`npm test` vitest run.

| Fixture | Entry points covered |
|---|---|
| `chain-neutral.ts` | `/types`, `/htlc-client`, `/state-machine`, `/assets`, `/routes`, `/routes/fee-policy`, `/coordinator`, `/config-validation`, `/approval` |
| `ethereum.ts` | `/ethereum`, `/ethereum/adapter` |
| `soroban.ts` | `/soroban`, `/soroban/adapter`, `/soroban/orchestrator` |
| `solana.ts` | `/solana`, `/solana/adapter`, `/solana/rpc-provider`, `/solana/account-validation`, `/solana/idl` |

The barrel (`@wafflefinance/sdk`) is covered by the existing
`test/examples.test.ts` suite which imports the barrel implicitly.

## Adding a fixture

1. Create a `.ts` file in this directory.
2. Import only from the package name (`@wafflefinance/sdk/<subpath>`), never
   from `../src/`.
3. Assign every exported symbol to a typed local variable so a type error is
   visible at compile time.
4. Export the locals to suppress "unused variable" warnings.
5. Add the new file to `tsconfig.consumer-src.json` and
   `tsconfig.consumer-dist.json` include arrays if they are explicit.
6. Update the table above and the compatibility table in `README.md`.

## Update policy

Re-run `npm run typecheck:consumers` after every change to `package.json#exports`
or any subpath entry file.  The CI `dep-review.yml` workflow runs this check
on every PR that touches `packages/sdk/`.
