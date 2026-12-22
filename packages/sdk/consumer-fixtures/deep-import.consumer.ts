/**
 * Deep-import failure fixture.
 *
 * This file intentionally imports from internal SDK paths that are NOT
 * listed in package.json#exports.  Each import must FAIL to type-check.
 *
 * HOW TO RUN
 * ----------
 * The check scripts expect this file to produce type errors:
 *
 *   pnpm --filter @wafflefinance/sdk exec tsc --noEmit -p tsconfig.consumer-dist.json 2>&1 \
 *     | grep deep-import.consumer.ts
 *   # expect: error TS2307 (Cannot find module) or TS2305 (no exported member)
 *
 * If tsc reports NO error for this file, the consumer validation pipeline is
 * broken — a deep import that should be blocked is being allowed.
 *
 * The validate:consumer script in package.json inverts the exit code for this
 * file so CI fails when the error is absent.
 */

// @ts-expect-error — this internal path is not in package.json#exports and
// must not be importable by consumers.
import { openDatabase } from "@wafflefinance/sdk/persistence/db";

// @ts-expect-error — internal implementation module, not a declared subpath.
import { createClient } from "@wafflefinance/sdk/dist/internal/client";

// @ts-expect-error — internal source module, not a declared subpath.
import { resolveConfig } from "@wafflefinance/sdk/src/config";

// @ts-expect-error — internal build artifact, not a declared subpath.
import { version } from "@wafflefinance/sdk/dist/index";

export {};