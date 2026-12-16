/**
 * scripts/test/release-manifest.test.mjs
 *
 * Repeat-generation and ordering tests for generate-release-manifest.mjs.
 *
 * Run with:
 *   node --test scripts/test/release-manifest.test.mjs
 *
 * Also aliased as:
 *   pnpm test:smoke:release-manifest  (from root package.json)
 *
 * Acceptance criteria:
 *   1. Repeated generation from unchanged inputs produces byte-for-byte
 *      identical output (the core determinism requirement).
 *   2. All top-level JSON object keys are alphabetically sorted.
 *   3. packages[] is sorted by package name.
 *   4. sdkExports[] is sorted alphabetically.
 *   5. contractArtifacts[] is sorted by contractName.
 *   6. deployments[] is sorted by filename.
 *   7. sortKeys() recursively normalises nested objects.
 *   8. stableStringify() is idempotent — parsing and re-serialising the output
 *      produces the same string.
 *   9. No timestamp, PID, or other per-invocation state appears in the manifest
 *      when --commit is omitted.
 *  10. verify-release-manifest.mjs exits 0 against a freshly generated manifest
 *      and exits 1 when the manifest has been tampered.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  buildManifest,
  sortKeys,
  stableStringify,
  sha256,
} from "../generate-release-manifest.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = resolve(__dirname, "..");
const VERIFY_SCRIPT = resolve(SCRIPTS_DIR, "verify-release-manifest.mjs");

// ── Helpers ───────────────────────────────────────────────────────────────────

const tempDirs = [];
function makeTempDir() {
  const d = mkdtempSync(join(tmpdir(), "waffle-manifest-test-"));
  tempDirs.push(d);
  return d;
}

process.on("exit", () => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function runVerify(manifestPath, extraArgs = []) {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "--eval",
     `import "${VERIFY_SCRIPT.replace(/\\/g, "/")}";`,
     "--manifest", manifestPath,
     ...extraArgs,
    ],
    { encoding: "utf8", timeout: 10_000 }
  );
}

function runVerifyDirect(manifestPath) {
  return spawnSync(
    process.execPath,
    [VERIFY_SCRIPT, "--manifest", manifestPath],
    { encoding: "utf8", timeout: 10_000 }
  );
}

// ── sortKeys ──────────────────────────────────────────────────────────────────

describe("sortKeys", () => {
  it("sorts top-level object keys alphabetically", () => {
    const result = sortKeys({ z: 1, a: 2, m: 3 });
    assert.deepEqual(Object.keys(result), ["a", "m", "z"]);
  });

  it("sorts nested object keys recursively", () => {
    const result = sortKeys({ outer: { z: 1, a: 2 }, b: { y: 10, c: 20 } });
    assert.deepEqual(Object.keys(result), ["b", "outer"]);
    assert.deepEqual(Object.keys(result.outer), ["a", "z"]);
    assert.deepEqual(Object.keys(result.b), ["c", "y"]);
  });

  it("preserves array element order (caller supplies stable sort)", () => {
    const input = [3, 1, 2];
    const result = sortKeys(input);
    assert.deepEqual(result, [3, 1, 2]);
  });

  it("recursively sorts keys inside array elements", () => {
    const result = sortKeys([{ z: 1, a: 2 }, { y: 3, b: 4 }]);
    assert.deepEqual(Object.keys(result[0]), ["a", "z"]);
    assert.deepEqual(Object.keys(result[1]), ["b", "y"]);
  });

  it("passes through primitives unchanged", () => {
    assert.equal(sortKeys(42), 42);
    assert.equal(sortKeys("hello"), "hello");
    assert.equal(sortKeys(null), null);
    assert.equal(sortKeys(true), true);
  });
});

// ── stableStringify ───────────────────────────────────────────────────────────

describe("stableStringify", () => {
  it("produces sorted keys in the output string", () => {
    const json = stableStringify({ z: 1, a: 2, m: 3 });
    const keys = Object.keys(JSON.parse(json));
    assert.deepEqual(keys, ["a", "m", "z"]);
  });

  it("is idempotent — parse + re-stringify produces the same string", () => {
    const original = stableStringify({ z: 1, nested: { y: 2, x: 3 }, arr: [3, 1, 2] });
    const roundtripped = stableStringify(JSON.parse(original));
    assert.equal(roundtripped, original);
  });

  it("two objects with identical data but different key insertion order produce the same output", () => {
    const a = stableStringify({ z: 1, a: 2 });
    const b = stableStringify({ a: 2, z: 1 });
    assert.equal(a, b);
  });
});

// ── sha256 ────────────────────────────────────────────────────────────────────

describe("sha256", () => {
  it("returns a 64-char hex string", () => {
    const digest = sha256("hello");
    assert.equal(typeof digest, "string");
    assert.equal(digest.length, 64);
    assert.match(digest, /^[0-9a-f]{64}$/);
  });

  it("is deterministic for the same input", () => {
    assert.equal(sha256("test"), sha256("test"));
  });

  it("produces different digests for different inputs", () => {
    assert.notEqual(sha256("a"), sha256("b"));
  });
});

// ── buildManifest — structure ─────────────────────────────────────────────────

describe("buildManifest structure", () => {
  const manifest = buildManifest({});

  it("includes manifestVersion field", () => {
    assert.equal(typeof manifest.manifestVersion, "string");
  });

  it("includes rootVersion field", () => {
    assert.equal(typeof manifest.rootVersion, "string");
  });

  it("includes packages array", () => {
    assert.ok(Array.isArray(manifest.packages));
  });

  it("includes deployments array", () => {
    assert.ok(Array.isArray(manifest.deployments));
  });

  it("includes sdkExports array", () => {
    assert.ok(Array.isArray(manifest.sdkExports));
  });

  it("includes contractArtifacts array", () => {
    assert.ok(Array.isArray(manifest.contractArtifacts));
  });

  it("omits commitSha when --commit is not supplied", () => {
    assert.equal(manifest.commitSha, undefined);
  });

  it("includes commitSha when --commit is supplied", () => {
    const m = buildManifest({ commit: "abc123" });
    assert.equal(m.commitSha, "abc123");
  });
});

// ── buildManifest — determinism ───────────────────────────────────────────────

describe("buildManifest determinism", () => {
  it("produces byte-for-byte identical output on two successive calls", () => {
    const first = stableStringify(buildManifest({}));
    const second = stableStringify(buildManifest({}));
    assert.equal(first, second,
      "Two successive buildManifest() calls produced different output — output is non-deterministic");
  });

  it("SHA-256 digest is identical for two successive calls", () => {
    const d1 = sha256(stableStringify(buildManifest({})));
    const d2 = sha256(stableStringify(buildManifest({})));
    assert.equal(d1, d2);
  });
});

// ── buildManifest — stable ordering ──────────────────────────────────────────

describe("buildManifest stable ordering", () => {
  const manifest = buildManifest({});

  it("packages[] is sorted alphabetically by name", () => {
    const names = manifest.packages.map((p) => p.name);
    const sorted = [...names].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(names, sorted,
      `packages[] is not sorted by name.\nActual:   ${JSON.stringify(names)}\nExpected: ${JSON.stringify(sorted)}`);
  });

  it("sdkExports[] is sorted alphabetically", () => {
    const exports_ = manifest.sdkExports;
    const sorted = [...exports_].sort();
    assert.deepEqual(exports_, sorted,
      `sdkExports[] is not sorted.\nActual:   ${JSON.stringify(exports_)}\nExpected: ${JSON.stringify(sorted)}`);
  });

  it("contractArtifacts[] is sorted alphabetically by contractName", () => {
    const names = manifest.contractArtifacts.map((c) => c.contractName);
    const sorted = [...names].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(names, sorted,
      `contractArtifacts[] is not sorted by contractName.\nActual:   ${JSON.stringify(names)}\nExpected: ${JSON.stringify(sorted)}`);
  });

  it("deployments[] is sorted alphabetically by file", () => {
    const files = manifest.deployments.map((d) => d.file);
    const sorted = [...files].sort();
    assert.deepEqual(files, sorted,
      `deployments[] is not sorted by file.\nActual:   ${JSON.stringify(files)}\nExpected: ${JSON.stringify(sorted)}`);
  });

  it("top-level manifest object keys are sorted alphabetically", () => {
    const serialised = stableStringify(manifest);
    const parsed = JSON.parse(serialised);
    const actual = Object.keys(parsed);
    const expected = [...actual].sort();
    assert.deepEqual(actual, expected,
      `Top-level manifest keys are not sorted.\nActual:   ${JSON.stringify(actual)}\nExpected: ${JSON.stringify(expected)}`);
  });
});

// ── No volatile fields ────────────────────────────────────────────────────────

describe("buildManifest has no volatile fields", () => {
  it("does not include a generatedAt / timestamp field", () => {
    const manifest = buildManifest({});
    const keys = Object.keys(manifest);
    for (const k of ["generatedAt", "timestamp", "ts", "date", "builtAt"]) {
      assert.ok(!keys.includes(k), `manifest should not have volatile field '${k}'`);
    }
  });

  it("does not include a process PID field", () => {
    const manifest = buildManifest({});
    assert.ok(!("pid" in manifest), "manifest should not include process.pid");
  });
});

// ── verify-release-manifest.mjs integration ──────────────────────────────────

describe("verify-release-manifest.mjs", () => {
  it("exits 0 when manifest matches a freshly generated one", () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "release-manifest.json");
    // Write a correctly generated manifest.
    const content = stableStringify(buildManifest({})) + "\n";
    writeFileSync(manifestPath, content);

    const result = runVerifyDirect(manifestPath);
    assert.equal(result.status, 0,
      `verify should exit 0 for a correct manifest.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  });

  it("exits 1 when the manifest has been tampered (single-field change)", () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "release-manifest.json");
    const manifest = buildManifest({});
    // Tamper: change the rootVersion.
    manifest.rootVersion = "999.999.999-tampered";
    writeFileSync(manifestPath, stableStringify(manifest) + "\n");

    const result = runVerifyDirect(manifestPath);
    assert.equal(result.status, 1,
      `verify should exit 1 for a tampered manifest.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  });

  it("exits 1 when the manifest file does not exist", () => {
    const result = runVerifyDirect("/nonexistent/path/release-manifest.json");
    assert.equal(result.status, 1);
  });

  it("includes a diff in stderr when the manifest has drifted", () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "release-manifest.json");
    const manifest = buildManifest({});
    manifest.rootVersion = "0.0.0-drifted";
    writeFileSync(manifestPath, stableStringify(manifest) + "\n");

    const result = runVerifyDirect(manifestPath);
    // The drift message should tell the operator what changed and how to fix it.
    const combined = result.stdout + result.stderr;
    assert.ok(
      combined.includes("drifted") || combined.includes("diff") || combined.includes("Diff"),
      `Expected drift explanation in output.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
    );
    assert.ok(
      combined.includes("generate-release-manifest"),
      "Expected fix instruction in output"
    );
  });
});
