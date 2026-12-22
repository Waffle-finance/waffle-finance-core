#!/usr/bin/env node
/**
 * scripts/generate-release-manifest.mjs
 *
 * Generates a deterministic JSON release manifest that captures the current
 * state of workspace package versions, Ethereum deployment addresses, and SDK
 * export paths.
 *
 * "Deterministic" means: given the same input files, repeated invocations
 * always produce byte-for-byte identical output.  This is enforced by:
 *
 *   1. Sorting all JSON object keys alphabetically before serialisation.
 *   2. Sorting all arrays by a stable canonical key (package name, contract
 *      name, or the value itself for primitive arrays).
 *   3. Never including timestamps, process PIDs, or other per-invocation state.
 *      (The git commit SHA is included only when explicitly passed via --commit.)
 *
 * Usage:
 *   node scripts/generate-release-manifest.mjs [--out <path>] [--commit <sha>]
 *
 * Defaults:
 *   --out      release-manifest.json  (at the repo root)
 *   --commit   omitted (manifest has no commitSha field)
 *
 * Output format: release-manifest.json (see inline JSDoc below)
 *
 * This script is intentionally dependency-free — it uses only Node built-ins so
 * it can run in CI before pnpm install.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

// ── Argument parsing ──────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { out: resolve(REPO_ROOT, "release-manifest.json"), commit: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out" && argv[i + 1]) { args.out = resolve(argv[++i]); continue; }
    if (argv[i] === "--commit" && argv[i + 1]) { args.commit = argv[++i]; continue; }
    if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node scripts/generate-release-manifest.mjs [--out <path>] [--commit <sha>]");
      process.exit(0);
    }
  }
  return args;
}

// ── Deterministic JSON serialisation ─────────────────────────────────────────

/**
 * Sort an object's keys alphabetically, recursively.
 * Arrays are left in the caller-supplied order (the caller is responsible for
 * providing a stable sort before passing the array in).
 */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys(value[k])])
    );
  }
  return value;
}

/** Serialise a value to JSON with sorted keys and 2-space indent, no trailing newline variance. */
function stableStringify(value) {
  return JSON.stringify(sortKeys(value), null, 2);
}

/** SHA-256 hex digest of a string. */
function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ── Workspace package collection ──────────────────────────────────────────────

const WORKSPACE_PACKAGES = [
  "contracts",
  "coordinator",
  "relayer",
  "frontend",
  "resolver",
  "e2e",
  "packages/sdk",
  "packages/config",
  "eslint-rules",
];

function readPackageJson(relPath) {
  const full = resolve(REPO_ROOT, relPath, "package.json");
  if (!existsSync(full)) return null;
  try {
    return JSON.parse(readFileSync(full, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Collect {name, version, path} for each workspace package, sorted by name.
 * Packages that don't exist on disk are skipped (they may not be present in all
 * checkout configurations).
 */
function collectPackages() {
  const entries = [];
  for (const rel of WORKSPACE_PACKAGES) {
    const pkg = readPackageJson(rel);
    if (!pkg) continue;
    entries.push({ name: pkg.name ?? rel, path: rel, version: pkg.version ?? "0.0.0" });
  }
  // Canonical sort: alphabetical by package name.
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

// ── Deployment manifest collection ───────────────────────────────────────────

/**
 * Find all deployments.*.json files at the repo root, sort them by filename,
 * and return a stable list of {network, ...addresses}.
 */
function collectDeployments() {
  const entries = [];
  const files = readdirSync(REPO_ROOT)
    .filter((f) => /^deployments\.[^.]+\.json$/.test(f))
    .sort(); // alphabetical → deterministic order

  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(resolve(REPO_ROOT, file), "utf8"));
      entries.push({ file, ...raw });
    } catch {
      // Malformed deployment file — skip rather than aborting so the manifest
      // can still be generated for other networks.
    }
  }
  return entries;
}

// ── SDK export path collection ────────────────────────────────────────────────

/**
 * Extract the sorted list of public export paths from packages/sdk/package.json.
 * Excludes internal/private subpaths (those starting with "./internal/").
 * Sorted alphabetically so additions/removals are obvious in diffs.
 */
function collectSdkExports() {
  const pkg = readPackageJson("packages/sdk");
  if (!pkg?.exports) return [];
  return Object.keys(pkg.exports)
    .filter((k) => !k.startsWith("./internal/") && k !== "./package.json")
    .sort();
}

// ── Hardhat artifact collection ───────────────────────────────────────────────

/**
 * Collect {contractName, bytecodeHash} for first-party Solidity contracts.
 * Uses the compiled Hardhat artifacts under contracts/artifacts/contracts/.
 * Returns an empty array if the artifacts directory doesn't exist (pre-compile).
 * Sorted by contractName for determinism.
 */
function collectContractArtifacts() {
  const artifactsDir = resolve(REPO_ROOT, "contracts/artifacts/contracts");
  if (!existsSync(artifactsDir)) return [];

  const entries = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      // Only process the main artifact files (not .dbg.json)
      if (!entry.name.endsWith(".json") || entry.name.endsWith(".dbg.json")) continue;
      try {
        const artifact = JSON.parse(readFileSync(full, "utf8"));
        if (!artifact.contractName || !artifact.bytecode) continue;
        // Skip interfaces and abstract contracts (empty bytecode).
        if (artifact.bytecode === "0x" || artifact.bytecode === "") continue;
        entries.push({
          contractName: artifact.contractName,
          bytecodeHash: sha256(artifact.bytecode),
          deployedBytecodeHash: sha256(artifact.deployedBytecode ?? ""),
        });
      } catch {
        // Skip unreadable artifacts.
      }
    }
  }
  walk(artifactsDir);
  // Canonical sort: alphabetical by contractName.
  return entries.sort((a, b) => a.contractName.localeCompare(b.contractName));
}

// ── Root package version ──────────────────────────────────────────────────────

function rootVersion() {
  const pkg = readPackageJson(".");
  return pkg?.version ?? "0.0.0";
}

// ── Manifest assembly ─────────────────────────────────────────────────────────

/**
 * Build the full release manifest object.
 *
 * Fields (all sorted alphabetically by stableStringify):
 *   manifestVersion   — format version for the verify script
 *   rootVersion       — version from the root package.json
 *   packages          — [{name, path, version}] sorted by name
 *   deployments       — [{file, network, ...}] sorted by filename
 *   sdkExports        — string[] sorted alphabetically
 *   contractArtifacts — [{contractName, bytecodeHash, deployedBytecodeHash}] sorted by contractName
 *   commitSha         — only present when --commit is supplied
 */
function buildManifest(opts) {
  const manifest = {
    manifestVersion: "1",
    rootVersion: rootVersion(),
    packages: collectPackages(),
    deployments: collectDeployments(),
    sdkExports: collectSdkExports(),
    contractArtifacts: collectContractArtifacts(),
  };
  if (opts.commit) manifest.commitSha = opts.commit;
  return manifest;
}

// ── Main ──────────────────────────────────────────────────────────────────────

function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = buildManifest(args);
  const output = stableStringify(manifest);

  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, output + "\n");

  console.log(`Release manifest written to: ${args.out}`);
  console.log(`  packages:          ${manifest.packages.length}`);
  console.log(`  deployments:       ${manifest.deployments.length}`);
  console.log(`  sdkExports:        ${manifest.sdkExports.length}`);
  console.log(`  contractArtifacts: ${manifest.contractArtifacts.length}`);
  console.log(`  digest (sha256):   ${sha256(output)}`);
}

main();

// ── Exports for the verify script and tests ───────────────────────────────────
export { buildManifest, stableStringify, sortKeys, sha256 };
