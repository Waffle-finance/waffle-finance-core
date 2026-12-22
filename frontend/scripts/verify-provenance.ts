/**
 * #1312 — Verify a frontend provenance statement.
 *
 * Fails closed (non-zero exit) when:
 *  - Required provenance fields are missing
 *  - The artifact digest doesn't match the current dist/ contents
 *  - The source commit doesn't match the working tree (optional check)
 *
 * Usage:
 *   pnpm exec tsx scripts/verify-provenance.ts [--provenance <file>] [--dist <dir>] [--expect-commit <sha>]
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";

interface Args {
  provenance: string;
  dist: string;
  expectCommit: string | null;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    provenance: resolve("dist/provenance.json"),
    dist: resolve("dist"),
    expectCommit: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: tsx scripts/verify-provenance.ts [--provenance <file>] [--dist <dir>] [--expect-commit <sha>]");
      process.exit(0);
    }
    if (arg === "--provenance") args.provenance = resolve(argv[++i]);
    else if (arg === "--dist") args.dist = resolve(argv[++i]);
    else if (arg === "--expect-commit") args.expectCommit = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function dirDigest(dir: string): string {
  const hash = createHash("sha256");
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) continue;
    if (fullPath === resolve("dist/provenance.json")) continue;
    const stat = statSync(fullPath);
    hash.update(entry.name);
    hash.update(String(stat.size));
    hash.update(String(stat.mtimeMs));
    hash.update(readFileSync(fullPath));
  }
  return hash.digest("hex");
}

function gitSha(): string | null {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf-8" }).trim() || null;
  } catch {
    return null;
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const errors: string[] = [];

  // ── Load provenance ──
  let provenance: any;
  try {
    provenance = JSON.parse(readFileSync(args.provenance, "utf-8"));
  } catch (err) {
    console.error(`Failed to read provenance file: ${args.provenance}`);
    process.exitCode = 1;
    return;
  }

  // ── Required field checks (fail closed) ──
  const required: Array<[string, any]> = [
    ["schema", provenance.schema],
    ["generatedAt", provenance.generatedAt],
    ["source.commit", provenance.source?.commit],
    ["build.workflow", provenance.build?.workflow],
    ["build.runId", provenance.build?.runId],
    ["artifact.digest", provenance.artifact?.digest],
    ["artifact.digestAlgorithm", provenance.artifact?.digestAlgorithm],
  ];

  for (const [path, value] of required) {
    if (value === undefined || value === null || value === "") {
      errors.push(`Missing required provenance field: ${path}`);
    }
  }

  // ── Schema check ──
  if (provenance.schema !== "wafflefinance-frontend-provenance/v1") {
    errors.push(`Unexpected provenance schema: ${provenance.schema}`);
  }

  // ── Digest check ──
  if (provenance.artifact?.digest && provenance.artifact.digestAlgorithm === "sha256") {
    const currentDigest = dirDigest(args.dist);
    if (currentDigest !== provenance.artifact.digest) {
      errors.push(
        `Artifact digest mismatch: provenance=${provenance.artifact.digest} current=${currentDigest}`
      );
    }
  }

  // ── Commit check (optional) ──
  if (args.expectCommit) {
    const currentSha = gitSha();
    if (currentSha && currentSha !== args.expectCommit) {
      errors.push(
        `Source commit mismatch: provenance=${provenance.source?.commit} expected=${args.expectCommit} current=${currentSha}`
      );
    }
    if (provenance.source?.commit !== args.expectCommit) {
      errors.push(
        `Provenance source commit does not match expected: ${provenance.source?.commit} !== ${args.expectCommit}`
      );
    }
  }

  if (errors.length > 0) {
    console.error("Provenance verification FAILED:");
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
    return;
  }

  console.log("Provenance verification PASSED");
  console.log(`  commit: ${provenance.source.commit}`);
  console.log(`  workflow: ${provenance.build.workflow}`);
  console.log(`  run: ${provenance.build.runId}`);
  console.log(`  digest: ${provenance.artifact.digest}`);
}

main();
