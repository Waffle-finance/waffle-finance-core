import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkSrc = path.resolve(here, "../packages/sdk/src");
const testUtilsSrc = path.resolve(here, "../packages/test-utils/src");

// Resolve @wafflefinance/sdk to its TypeScript source so the e2e tests don't
// require a separate build step. Vitest handles .ts via its TS loader; the
// .js extensions inside the SDK source are resolved by bundler-style
// moduleResolution, mirroring how the SDK's own unit tests run.
// @wafflefinance/test-utils is resolved the same way so the shared scenario
// catalogue (typed fixtures) is consumed as source, identically by every
// test package and with no build prerequisite.
export default defineConfig({
  test: {
    environment: "node",
    include: ["**/*.test.ts"]
  },
  resolve: {
    alias: [
      { find: /^@wafflefinance\/sdk\/secrets$/, replacement: path.join(sdkSrc, "secrets/index.ts") },
      { find: /^@wafflefinance\/sdk\/ethereum$/, replacement: path.join(sdkSrc, "ethereum/index.ts") },
      { find: /^@wafflefinance\/sdk\/soroban$/, replacement: path.join(sdkSrc, "soroban/index.ts") },
      { find: /^@wafflefinance\/sdk\/solana$/, replacement: path.join(sdkSrc, "solana/index.ts") },
      { find: /^@wafflefinance\/sdk\/state-machine$/, replacement: path.join(sdkSrc, "state-machine/index.ts") },
      { find: /^@wafflefinance\/sdk\/types$/, replacement: path.join(sdkSrc, "types/index.ts") },
      { find: /^@wafflefinance\/sdk$/, replacement: path.join(sdkSrc, "index.ts") },
      { find: /^@wafflefinance\/test-utils\/scenarios$/, replacement: path.join(testUtilsSrc, "scenarios.ts") }
    ]
  }
});
