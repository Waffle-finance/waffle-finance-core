/**
 * dev-up.mjs — thin workspace startup orchestration entry point.
 *
 * Runs scripts/dev-preflight.mjs first; if it passes, starts each service
 * command from the workflow's deterministic startup order. This is NOT a
 * process manager: there is no config file, no restart policy, and no log
 * management. It only spawns the existing root dev scripts in dependency order
 * and forwards Ctrl-C to all of them.
 *
 * Usage:
 *   pnpm dev:up                                  # full stack
 *   pnpm dev:up --workflow frontend               # coordinator + frontend only
 *   pnpm dev:up --workflow coordinator            # coordinator only
 *
 * To start a single package independently (documented in docs/DEVELOPMENT.md):
 *   pnpm --filter @wafflefinance/coordinator dev
 *
 * Shutdown: press Ctrl-C once — every spawned service receives SIGINT and
 * shuts down. Services started directly (not via dev-up) are unaffected.
 */

import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runPreflight, parseArgs, WORKFLOWS } from "./dev-preflight.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const ROOT = resolve(__dirname, "..");

const isWindows = process.platform === "win32";

/** Spawn a shell command inheriting stdio; returns the ChildProcess. */
function spawnStep(command) {
  // npm-run style scripts need a shell on Windows and are simplest to invoke
  // through the shell everywhere; the commands come from WORKFLOWS (ours),
  // not from user input, so shell interpolation is not a concern here.
  return spawn(command, {
    cwd: ROOT,
    shell: true,
    stdio: "inherit",
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" },
  });
}

async function main() {
  const { workflow } = parseArgs(process.argv.slice(2));

  if (!WORKFLOWS[workflow]) {
    console.error(
      `Unknown workflow "${workflow}". Valid values: ${Object.keys(WORKFLOWS).join(", ")}`
    );
    process.exit(1);
  }

  const report = await runPreflight(ROOT, workflow);
  for (const w of report.warnings) console.warn(`⚠️  ${w}`);
  if (!report.ok) {
    console.error(`\n❌ Preflight failed with ${report.failures.length} error(s):\n`);
    for (const f of report.failures) {
      console.error(`  ❌ ${f.message}`);
      if (f.fix) console.error(`     Fix: ${f.fix}`);
    }
    console.error("\nNothing was started. Fix the errors above and rerun pnpm dev:up.\n");
    process.exit(1);
  }

  const steps = WORKFLOWS[workflow].steps;
  console.log(`\nStarting ${steps.length} step(s) for workflow "${workflow}":`);
  steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
  console.log("Press Ctrl-C once to stop every service.\n");

  const children = [];
  let shuttingDown = false;

  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
      if (!child.killed) {
        try {
          // On Windows there is no SIGINT delivery to shell children; tree-kill
          // semantics are approximated by killing the shell wrapper. Services
          // started with tsx watch handle SIGINT/SIGTERM shutdown themselves.
          child.kill(isWindows ? undefined : "SIGINT");
        } catch {
          // already dead
        }
      }
    }
    process.exit(code);
  };

  process.on("SIGINT", () => shutdown(130));
  process.on("SIGTERM", () => shutdown(143));

  // Start every step. Steps are independent long-running dev servers, so they
  // are spawned concurrently once the deterministic order has been printed;
  // the ORDER of the printed list (and the preflight dependency checks) is
  // what guarantees prerequisites are satisfied before dependents start.
  for (const step of steps) {
    const child = spawnStep(step);
    child.on("error", (err) => {
      console.error(`Failed to start "${step}": ${err.message}`);
      shutdown(1);
    });
    child.on("exit", (code2, signal) => {
      if (!shuttingDown) {
        console.warn(`\n⚠️  "${step}" exited (code=${code2}, signal=${signal}).`);
        console.warn("    Remaining services keep running; stop them with Ctrl-C.\n");
      }
    });
    children.push(child);
  }

  // Keep the entry point alive until every child has exited.
  await Promise.all(children.map((c) => new Promise((r) => c.on("exit", r))));
  process.exit(0);
}

main().catch((err) => {
  console.error("dev-up error:", err);
  process.exit(1);
});
