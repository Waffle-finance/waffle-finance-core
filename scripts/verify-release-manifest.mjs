#!/usr/bin/env node
/**
 * scripts/verify-release-manifest.mjs
 *
 * Verifies that the committed release-manifest.json is consistent with the
 * current state of the workspace.  Re-runs the same generation logic as
 * generate-release-manifest.mjs and compares the result byte-for-byte.
 *
 * Usage:
 *   node scripts/verify-release-manifest.mjs [--manifest <path>] [--commit <sha>]
 *
 * Exits 0 when the manifest is up-to-date, 1 when it has drifted.
 *
 * This script is intentionally dependency-free — it uses only Node built-ins so
 * it can run in CI before pnpm install.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest, stableStringify, sha256 } from "./generate-release-manifest.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

// ── Argument parsing ──────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {
    manifest: resolve(REPO_ROOT, "release-manifest.json"),
    commit: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--manifest" && argv[i + 1]) { args.manifest = resolve(argv[++i]); continue; }
    if (argv[i] === "--commit" && argv[i + 1]) { args.commit = argv[++i]; continue; }
    if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node scripts/verify-release-manifest.mjs [--manifest <path>] [--commit <sha>]");
      process.exit(0);
    }
  }
  return args;
}

// ── Diff helpers ──────────────────────────────────────────────────────────────

/**
 * Produce a human-readable, line-numbered diff of two multi-line strings.
 * Only lines that differ are shown, with 2 lines of context either side.
 * This keeps output concise even for large manifests.
 */
function contextDiff(labelA, textA, labelB, textB) {
  const linesA = textA.split("\n");
  const linesB = textB.split("\n");
  const maxLen = Math.max(linesA.length, linesB.length);
  const CONTEXT = 2;

  const diffLines = new Set();
  for (let i = 0; i < maxLen; i++) {
    if ((linesA[i] ?? "") !== (linesB[i] ?? "")) diffLines.add(i);
  }

  if (diffLines.size === 0) return null;

  const show = new Set();
  for (const i of diffLines) {
    for (let c = Math.max(0, i - CONTEXT); c <= Math.min(maxLen - 1, i + CONTEXT); c++) {
      show.add(c);
    }
  }

  const output = [`--- ${labelA}`, `+++ ${labelB}`];
  let prev = -1;
  for (const i of [...show].sort((a, b) => a - b)) {
    if (prev !== -1 && i > prev + 1) output.push("...");
    const a = linesA[i] ?? "<missing>";
    const b = linesB[i] ?? "<missing>";
    if (diffLines.has(i)) {
      output.push(`- ${i + 1}: ${a}`);
      output.push(`+ ${i + 1}: ${b}`);
    } else {
      output.push(`  ${i + 1}: ${a}`);
    }
    prev = i;
  }
  return output.join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────────

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!existsSync(args.manifest)) {
    console.error(`\nError: manifest not found at ${args.manifest}`);
    console.error("Run: node scripts/generate-release-manifest.mjs");
    process.exit(1);
  }

  const committed = readFileSync(args.manifest, "utf8");
  const freshManifest = buildManifest({ commit: args.commit });
  const fresh = stableStringify(freshManifest) + "\n";

  if (committed === fresh) {
    console.log("✅  Release manifest is up-to-date.");
    console.log(`    digest (sha256): ${sha256(committed.trimEnd())}`);
    return;
  }

  console.error("❌  Release manifest has drifted from the workspace state.");
  console.error(`    committed digest: ${sha256(committed.trimEnd())}`);
  console.error(`    fresh digest:     ${sha256(fresh.trimEnd())}`);
  console.error("\nDiff (committed vs fresh):");
  const diff = contextDiff(args.manifest, committed, "<fresh>", fresh);
  if (diff) console.error(diff);
  console.error("\nTo fix: node scripts/generate-release-manifest.mjs && git add release-manifest.json");
  process.exit(1);
}

main();
