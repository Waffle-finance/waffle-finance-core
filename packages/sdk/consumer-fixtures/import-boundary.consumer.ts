/**
 * Import boundary fixture — demonstrates both permitted and blocked imports.
 *
 * HOW THIS IS USED
 * ----------------
 * This file is a documentation fixture. It is NOT included in any tsconfig
 * compilation target — it exists to demonstrate what the import boundary
 * rules mean in practice, complementing `check-import-boundaries.mjs`.
 *
 * PERMITTED IMPORTS (every subpath in package.json#exports)
 * ---------------------------------------------------------
 * Any consumer — in-repo or external — may import the following:
 *
 *   import { ... } from "@wafflefinance/sdk"                     // root
 *   import { ... } from "@wafflefinance/sdk/types"
 *   import { ... } from "@wafflefinance/sdk/state-machine"
 *   import { ... } from "@wafflefinance/sdk/secrets"
 *   import { ... } from "@wafflefinance/sdk/htlc-client"
 *   import { ... } from "@wafflefinance/sdk/coordinator"
 *   import { ... } from "@wafflefinance/sdk/assets"
 *   import { ... } from "@wafflefinance/sdk/routes"
 *   import { ... } from "@wafflefinance/sdk/routes/fee-policy"
 *   import { ... } from "@wafflefinance/sdk/config-validation"
 *   import { ... } from "@wafflefinance/sdk/ethereum"
 *   import { ... } from "@wafflefinance/sdk/ethereum/adapter"
 *   import { ... } from "@wafflefinance/sdk/soroban"
 *   import { ... } from "@wafflefinance/sdk/soroban/adapter"
 *   import { ... } from "@wafflefinance/sdk/soroban/orchestrator"
 *   import { ... } from "@wafflefinance/sdk/solana"
 *   import { ... } from "@wafflefinance/sdk/solana/adapter"
 *   import { ... } from "@wafflefinance/sdk/solana/rpc-provider"
 *   import { ... } from "@wafflefinance/sdk/solana/account-validation"
 *   import { ... } from "@wafflefinance/sdk/solana/wallet"
 *   import { ... } from "@wafflefinance/sdk/solana/idl"
 *   import { ... } from "@wafflefinance/sdk/internal/fixtures"   // internal tooling
 *   import { ... } from "@wafflefinance/sdk/approval"
 *
 * BLOCKED IMPORTS (private paths not in exports map)
 * --------------------------------------------------
 * The following import styles are NEVER permitted for external consumers and
 * are caught by `scripts/check-import-boundaries.mjs`:
 *
 *   import { ... } from "@wafflefinance/sdk/src/secrets/index"     // src/ internals
 *   import { ... } from "@wafflefinance/sdk/dist/secrets/index"    // dist/ internals
 *   import { ... } from "@wafflefinance/sdk/src/coordinator/http"  // private module
 *   import { ... } from "@wafflefinance/sdk/persistence/db"        // non-existent export
 *
 * HOW TO EXPOSE A NEW SUBPATH
 * ---------------------------
 * 1. Add the entry to `packages/sdk/package.json#exports`:
 *
 *      "./my-new-subpath": {
 *        "types": "./dist/my-new-subpath/index.d.ts",
 *        "import": "./dist/my-new-subpath/index.js"
 *      }
 *
 * 2. Create the corresponding source module under `src/my-new-subpath/index.ts`.
 *
 * 3. Add the path mapping to `tsconfig.consumer-src.json` and
 *    `tsconfig.consumer-dist.json` so consumer fixtures can type-check it.
 *
 * 4. Add a usage line to `consumer-fixtures/built-dist.consumer.ts` and
 *    `consumer-fixtures/source-alias.consumer.ts` to verify the type-check.
 *
 * 5. Run `pnpm validate:import-boundaries` to confirm the new path is
 *    correctly recognized as public.
 *
 * ALLOWLISTING AN INTENTIONAL EXCEPTION
 * --------------------------------------
 * When a cross-package private import is intentional (e.g. a monorepo-internal
 * test helper that deliberately reaches private source), add an entry to
 * `BOUNDARY_EXCEPTIONS` in `scripts/check-import-boundaries.mjs`.
 *
 * Every exception requires:
 *   - fromPackage: the package containing the importing file
 *   - toPackage:   the package being imported
 *   - pathPattern: exact string or regex matching the import specifier
 *   - reason:      a clear explanation of why the exception is intentional
 *
 * This file is intentionally not compiled — it is documentation only.
 */

export {};
