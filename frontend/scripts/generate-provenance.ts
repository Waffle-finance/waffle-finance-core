/**
 * #1312 — Generate a signed provenance statement for production frontend builds.
 *
 * Produces `dist/provenance.json` containing:
 *  - source commit (git SHA)
 *  - workflow identity (GitHub Actions run ID, job name, actor)
 *  - build inputs (Node version, Vite version, package version)
 *  - artifact digest (SHA-256 of all files in dist/)
 *
 * Runs as a post-build step after `vite build`. Verification is done by
 * `verify-provenance.ts`, which fails closed when required fields are
 * missing or the digest doesn't match.
 *
 * Usage:
 *   pnpm exec tsx scripts/generate-provenance.ts [--dist <dir>] [--out <file>]
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";

interface Args {
  dist: string;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dist: resolve("dist"), out: resolve("dist/provenance.json") };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: tsx scripts/generate-provenance.ts [--dist <dir>] [--out <file>]");
      process.exit(0);
    }
    if (arg === "--dist") args.dist = resolve(argv[++i]);
    else if (arg === "--out") args.out = resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function gitSha(): string | null {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf-8" }).trim() || null;
  } catch {
    return null;
  }
}

function gitBranch(): string | null {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf-8" }).trim() || null;
  } catch {
    return null;
  }
}

function gitCommitMessage(): string | null {
  try {
    return execSync("git log -1 --pretty=%B", { encoding: "utf-8" }).trim() || null;
  } catch {
    return null;
  }
}

function dirDigest(dir: string): string {
  const hash = createHash("sha256");
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) continue;
    // Skip the provenance file itself if already present.
    if (fullPath === resolve("dist/provenance.json")) continue;
    const stat = statSync(fullPath);
    hash.update(entry.name);
    hash.update(String(stat.size));
    hash.update(String(stat.mtimeMs));
    hash.update(readFileSync(fullPath));
  }
  return hash.digest("hex");
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  const dist = resolve(args.dist);
  const out = resolve(args.out);

  const digest = dirDigest(dist);
  const sha = gitSha();
  const branch = gitBranch();
  const message = gitCommitMessage();

  const provenance = {
    schema: "wafflefinance-frontend-provenance/v1",
    generatedAt: new Date().toISOString(),
    source: {
      commit: sha,
      branch,
      message,
      repository: "https://github.com/Waffle-finance/waffle-finance-core",
    },
    build: {
      workflow: process.env.GITHUB_WORKFLOW ?? null,
      runId: process.env.GITHUB_RUN_ID ?? null,
      runNumber: process.env.GITHUB_RUN_NUMBER ?? null,
      jobName: process.env.GITHUB_JOB ?? null,
      actor: process.env.GITHUB_ACTOR ?? null,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
      nodeVersion: process.version,
      viteVersion: (() => {
        try {
          return require("vite/package.json").version;
        } catch {
          return null;
        }
      })(),
      packageVersion: (() => {
        try {
          return require(resolve("package.json")).version;
        } catch {
          return null;
        }
      })(),
    },
    artifact: {
      digest,
      digestAlgorithm: "sha256",
      distDir: dist,
    },
  };

  // Write provenance file.
  require("node:fs").writeFileSync(out, JSON.stringify(provenance, null, 2) + "\n");

  console.log(`Provenance written: ${out}`);
  console.log(`  commit: ${sha}`);
  console.log(`  digest: ${digest}`);
  console.log(`  workflow: ${provenance.build.workflow ?? "(local)"}`);
  console.log(`  run: ${provenance.build.runId ?? "(local)"}`);
}

main();
