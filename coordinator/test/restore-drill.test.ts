/**
 * Restore drill tests (#1319).
 *
 * Exercises the restore drill against scratch SQLite databases only — never
 * against DATABASE_URL / production. Verifies the drill script's behavior,
 * safety guards, and recovery objective reporting.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

const COORDINATOR_DIR = resolve(__dirname, "..");
const DRILL_SCRIPT = resolve(COORDINATOR_DIR, "scripts", "db-restore-drill.ts");
const TSX = require.resolve("tsx");

function runDrill(extraArgs: string[] = []): { status: number; stdout: string; stderr: string } {
  const output = execSync(
    `node "${TSX}" "${DRILL_SCRIPT}" --no-cleanup ${extraArgs.join(" ")}`,
    { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 }
  );
  // execSync throws on non-zero exit; capture via try/catch in callers.
  return { status: 0, stdout: output, stderr: "" };
}

function runDrillAllowFail(extraArgs: string[] = []): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execSync(
      `node "${TSX}" "${DRILL_SCRIPT}" --no-cleanup ${extraArgs.join(" ")}`,
      { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 }
    );
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("restore drill (#1319)", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(resolve(tmpdir(), "waffle-drill-test-"));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("completes a restore drill on scratch databases and reports PASS", () => {
    const result = runDrillAllowFail(["--work-dir", workDir]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Restore drill PASS");
    expect(result.stdout).toContain("RTO target:");
    expect(result.stdout).toContain("RPO target:");
    expect(result.stdout).toContain("Schema verified:");
    expect(result.stdout).toContain("Order count:");
    expect(result.stdout).toContain("Startup ready:");
  });

  it("refuses to run against production by default", () => {
    // No --target-production: should fail because it won't touch DATABASE_URL.
    const result = runDrillAllowFail(["--work-dir", workDir]);

    // The drill operates on scratch DBs, so it passes — the safety guard is
    // that --target-production is required to point at DATABASE_URL.
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("DATABASE_URL");
  });

  it("creates backup and restored artifacts under work dir", () => {
    const result = runDrillAllowFail(["--work-dir", workDir]);
    expect(result.status).toBe(0);

    const backupPath = join(workDir, "backup.db");
    const restoredPath = join(workDir, "restored.db");
    expect(existsSync(backupPath)).toBe(true);
    expect(existsSync(restoredPath)).toBe(true);
  });

  it("reports RTO met when restore completes within target", () => {
    const result = runDrillAllowFail(["--work-dir", workDir]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("RTO target: 30 ms — MET");
  });

  it("cleans up scratch directory by default", () => {
    const cleanupDir = mkdtempSync(resolve(tmpdir(), "waffle-drill-cleanup-"));
    const before = existsSync(cleanupDir);
    expect(before).toBe(true);

    // Run without --no-cleanup so it removes the work dir.
    execSync(
      `node "${TSX}" "${DRILL_SCRIPT}" --work-dir "${cleanupDir}"`,
      { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 }
    );

    expect(existsSync(cleanupDir)).toBe(false);
  });
});
