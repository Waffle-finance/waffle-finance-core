/**
 * dev-preflight.mjs — workspace startup preflight check.
 *
 * Verifies that all required build outputs and runtime prerequisites exist
 * before services are started.  Produces actionable, human-readable errors
 * instead of the opaque module-resolution failures that occur when packages
 * are started in the wrong order (e.g. starting the coordinator before the
 * shared SDK has been built).
 *
 * Usage:
 *   node scripts/dev-preflight.mjs                       # full stack (default)
 *   node scripts/dev-preflight.mjs --workflow coordinator
 *   node scripts/dev-preflight.mjs --workflow frontend
 *   node scripts/dev-preflight.mjs --workflow contracts
 *
 * Exit codes:
 *   0 — all checks passed
 *   1 — one or more prerequisites are missing; messages explain what to run
 *
 * The check functions are exported so scripts/test/dev-preflight.test.mjs can
 * exercise them against synthetic inputs without touching the real workspace.
 */

import { execSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// ── Workflows ─────────────────────────────────────────────────────────────────

/**
 * Deterministic startup order per supported workflow. `services` lists the
 * workspace services the workflow needs (used for port probes); `steps` lists
 * the root commands to run, in order, once preflight passes.
 */
export const WORKFLOWS = {
  full: {
    services: ["coordinator", "relayer", "frontend"],
    steps: [
      "pnpm coordinator:dev",
      "pnpm relayer:dev",
      "VITE_API_BASE_URL=http://localhost:3001 pnpm frontend:dev",
    ],
  },
  coordinator: {
    services: ["coordinator"],
    steps: ["pnpm coordinator:dev"],
  },
  frontend: {
    services: ["coordinator", "frontend"],
    steps: [
      "pnpm coordinator:dev",
      "VITE_API_BASE_URL=http://localhost:3001 pnpm frontend:dev",
    ],
  },
  contracts: {
    services: [],
    steps: ["pnpm contracts:compile"],
  },
};

export const SERVICE_PORTS = {
  coordinator: 3001,
  relayer: 3002,
  frontend: 5173,
};

export const SDK_BUILD_COMMAND = "pnpm --filter @wafflefinance/sdk build";

export const TOOLCHAIN_MINIMUMS = { node: "22.5.0", pnpm: "8.15.0" };

// ── Reporting ─────────────────────────────────────────────────────────────────

export class PreflightReport {
  constructor() {
    this.passes = [];
    this.warnings = [];
    this.failures = []; // { message, fix }
  }

  pass(message) {
    this.passes.push(message);
  }

  warn(message) {
    this.warnings.push(message);
  }

  fail(message, fix) {
    this.failures.push({ message, fix });
  }

  get ok() {
    return this.failures.length === 0;
  }
}

// ── Version utilities ─────────────────────────────────────────────────────────

/** True when `actual` >= `required` under a lenient semver comparison. */
export function semverAtLeast(actual, required) {
  const parse = (v) =>
    String(v)
      .replace(/[^0-9.]/g, "")
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(actual);
  const r = parse(required);
  for (let i = 0; i < Math.max(a.length, r.length); i++) {
    const av = a[i] ?? 0;
    const rv = r[i] ?? 0;
    if (av > rv) return true;
    if (av < rv) return false;
  }
  return true;
}

// ── Pure checks (no filesystem or network access) ────────────────────────────

/**
 * Check toolchain versions against minimums.
 * `versions` = { node, pnpm } where a null value means "not installed".
 */
export function checkToolchain(report, versions, minimums = TOOLCHAIN_MINIMUMS) {
  const nodeVersion = versions.node;
  const pnpmVersion = versions.pnpm;

  if (!nodeVersion) {
    report.fail("node is not on PATH", "Install Node.js >= 22.5.0 — https://nodejs.org");
  } else if (!semverAtLeast(nodeVersion, minimums.node)) {
    report.fail(
      `Node.js ${nodeVersion} is older than the required ${minimums.node}`,
      "Run: nvm use  (uses .nvmrc)  or  install Node 22 LTS from https://nodejs.org"
    );
  } else {
    report.pass(`Node.js ${nodeVersion}`);
  }

  if (!pnpmVersion) {
    report.fail("pnpm is not on PATH", "npm install -g pnpm@8.15.0");
  } else if (!semverAtLeast(pnpmVersion, minimums.pnpm)) {
    report.fail(
      `pnpm ${pnpmVersion} is older than the required ${minimums.pnpm}`,
      "npm install -g pnpm@8.15.0"
    );
  } else {
    report.pass(`pnpm ${pnpmVersion}`);
  }
}

/**
 * Check workspace prerequisites.
 * `paths` = { envFile, modulesYaml, vitestBin } — booleans for existence.
 */
export function checkWorkspaceFiles(report, paths) {
  if (!paths.envFile) {
    report.fail(
      ".env file is missing",
      "cp env.example .env  (then fill in real values for the services you need)"
    );
  } else {
    report.pass(".env file exists");
  }

  if (!paths.modulesYaml) {
    report.fail("pnpm workspace node_modules not found", "pnpm install");
  } else {
    report.pass("root node_modules installed");
  }

  if (paths.modulesYaml && !paths.vitestBin) {
    report.fail(
      "vitest binary not found — node_modules may be incomplete",
      "pnpm install"
    );
  }
}

/**
 * Check the SDK build output. `distFiles` lists relative paths that exist under
 * packages/sdk/dist (e.g. ["index.js", "secrets/index.js"]); pass [] when
 * dist/ is absent. When node_modules exists but dist/ does not, the failure
 * names the exact build command instead of leaving a module-resolution error.
 */
export function checkSdkBuild(report, distFiles) {
  if (distFiles.length === 0) {
    report.fail(
      "packages/sdk/dist/ does not exist — the shared SDK has not been built, " +
        "so every service importing @wafflefinance/sdk will fail to resolve it",
      SDK_BUILD_COMMAND
    );
    return;
  }

  const required = ["index.js", "secrets/index.js"];
  const missing = required.filter((f) => !distFiles.includes(f));
  if (missing.length > 0) {
    report.fail(
      `packages/sdk/dist/ is incomplete (missing ${missing.join(", ")})`,
      `${SDK_BUILD_COMMAND}  (rebuild the SDK before starting dependent services)`
    );
    return;
  }

  report.pass("SDK dist/ exists with subpath exports");
}

/** Contract artifacts are optional — only warn when absent. */
export function checkContractsArtifacts(report, artifactsDirExists) {
  if (!artifactsDirExists) {
    report.warn(
      "contracts/artifacts/ not found — Solidity contracts have not been compiled.\n" +
        "     Required only for contract deployment or Hardhat tests.\n" +
        "     Run: pnpm contracts:compile"
    );
  } else {
    report.pass("contracts/artifacts/ exists");
  }
}

/**
 * Check service ports for the requested workflow.
 * `occupied` maps a service name to true when its port answered a probe.
 * An already-running service is reported as a warning (not a failure) so the
 * caller can skip starting it again or stop it deliberately.
 */
export function checkServicePorts(report, workflow, occupied) {
  const services = WORKFLOWS[workflow]?.services ?? [];
  for (const service of services) {
    if (occupied[service]) {
      report.warn(
        `${service} appears to already be running on port ${SERVICE_PORTS[service]} — ` +
          "stop it first if you want a fresh instance."
      );
    } else {
      report.pass(`port ${SERVICE_PORTS[service]} (${service}) is free`);
    }
  }
}

// ── Filesystem / network adapters ─────────────────────────────────────────────

/**
 * List the relative paths that exist under packages/sdk/dist and matter for
 * the preflight check. Only descends into dist/ and dist/secrets/ — the
 * required entry points live there.
 */
export function listSdkDistFiles(root) {
  const distDir = join(root, "packages", "sdk", "dist");
  if (!existsSync(distDir)) return [];

  const files = [];
  for (const entry of safeReaddir(distDir)) {
    if (entry.isDirectory()) {
      if (entry.name === "secrets") {
        for (const sub of safeReaddir(join(distDir, entry.name))) {
          if (sub.isFile()) files.push(`${entry.name}/${sub.name}`);
        }
      }
    } else if (entry.isFile()) {
      files.push(entry.name);
    }
  }
  return files;
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Probe a TCP port on 127.0.0.1. Resolves true when something is listening. */
export function probePort(port, timeoutMs = 250) {
  return new Promise((resolvePromise) => {
    const socket = new net.Socket();
    const done = (result) => {
      socket.destroy();
      resolvePromise(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, "127.0.0.1");
  });
}

function probePnpmVersion() {
  try {
    return execSync("pnpm --version", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

// ── Orchestration ─────────────────────────────────────────────────────────────

export function parseArgs(argv = process.argv.slice(2)) {
  const idx = argv.indexOf("--workflow");
  const workflow = idx !== -1 ? (argv[idx + 1] ?? "full") : "full";
  return { workflow };
}

/**
 * Run every preflight check for the requested workflow and return the report.
 * The report is data-only; printing and exit codes happen in main().
 */
export async function runPreflight(root, workflow = "full") {
  const report = new PreflightReport();

  checkToolchain(report, {
    node: process.version.replace(/^v/, ""),
    pnpm: probePnpmVersion(),
  });

  checkWorkspaceFiles(report, {
    envFile: existsSync(join(root, ".env")),
    modulesYaml: existsSync(join(root, "node_modules", ".modules.yaml")),
    vitestBin:
      existsSync(join(root, "node_modules", ".bin", "vitest")) ||
      existsSync(join(root, "node_modules", ".bin", "vitest.cmd")),
  });

  checkSdkBuild(report, listSdkDistFiles(root));
  checkContractsArtifacts(report, existsSync(join(root, "contracts", "artifacts")));

  const occupied = {};
  for (const service of WORKFLOWS[workflow]?.services ?? []) {
    occupied[service] = await probePort(SERVICE_PORTS[service]);
  }
  checkServicePorts(report, workflow, occupied);

  return report;
}

// ── CLI entry point ───────────────────────────────────────────────────────────

function heading(title) {
  console.log(`\n── ${title} ${"─".repeat(Math.max(0, 60 - title.length))}`);
}

async function main() {
  const { workflow } = parseArgs();

  console.log("\n=== WaffleFinance dev-preflight ===");
  console.log(`Workflow: ${workflow}`);

  if (!WORKFLOWS[workflow]) {
    console.error(
      `\n❌ Unknown workflow "${workflow}". Valid values: ${Object.keys(WORKFLOWS).join(", ")}\n`
    );
    process.exit(1);
  }

  const report = await runPreflight(resolve(__dirname, ".."), workflow);

  heading("Checks");
  for (const p of report.passes) console.log(`  ✅ ${p}`);
  for (const w of report.warnings) console.warn(`  ⚠️  ${w}`);

  heading("Deterministic startup order");
  WORKFLOWS[workflow].steps.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));

  if (!report.ok) {
    console.error(`\n❌ Preflight failed with ${report.failures.length} error(s):\n`);
    for (const f of report.failures) {
      console.error(`  ❌ ${f.message}`);
      if (f.fix) console.error(`     Fix: ${f.fix}`);
    }
    console.error("");
    process.exit(1);
  }

  console.log("\n✅ All preflight checks passed. Safe to run the startup order above.\n");
}

// Run only when executed directly (not when imported by the tests).
if (import.meta.url === pathToFileUrl(process.argv[1] ?? "")) {
  main().catch((err) => {
    console.error("Preflight script error:", err);
    process.exit(1);
  });
}

function pathToFileUrl(p) {
  return new URL(`file:///${p.replace(/\\/g, "/")}`).href;
}
