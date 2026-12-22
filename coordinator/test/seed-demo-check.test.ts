/**
 * Regression tests: seed-demo --check mode leaves the database untouched.
 *
 * Acceptance criteria:
 *   - Running the script with --check outputs "Mode: CHECK" before returning.
 *   - No rows are inserted into the orders table.
 *   - The database file's modification time does not change.
 *   - The script's stdout lists every demo order that would be seeded.
 *
 * The tests run seed-demo.ts as a child process via `tsx` so that the
 * `process.argv` path (which CHECK_MODE reads) is exercised exactly as it
 * is in production. A fresh, empty SQLite database is created in a temp
 * directory for each test so there is no shared state.
 */

import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  statSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

// Path helpers relative to the coordinator package root.
const COORDINATOR_ROOT = resolve(process.cwd());
const SCHEMA_SQL = resolve(COORDINATOR_ROOT, "src/persistence/schema.sql");
const SEED_DEMO_SCRIPT = resolve(COORDINATOR_ROOT, "scripts/seed-demo.ts");

const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeTempDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "waffle-seed-demo-check-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "test.db");

  // Create an empty schema so the database file exists (seed-demo would open
  // the same database; check mode must leave it unmodified).
  const db = new DatabaseSync(dbPath);
  try {
    const schema = readFileSync(SCHEMA_SQL, "utf8");
    db.exec(schema);
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

function runSeedDemo(
  dbPath: string,
  extraArgs: string[] = []
): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync(
    "node",
    [
      "--import",
      "tsx/esm",
      SEED_DEMO_SCRIPT,
      ...extraArgs,
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: `file:${dbPath}`,
        // Silence pino output to keep test output clean.
        LOG_LEVEL: "silent",
      },
      encoding: "utf8",
      cwd: COORDINATOR_ROOT,
      timeout: 15_000,
    }
  );
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.status,
  };
}

function countOrderRows(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT count(*) AS n FROM orders").get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("seed-demo --check mode", () => {
  it("prints 'Mode: CHECK' as the first output line", () => {
    const { dbPath } = makeTempDb();
    const { stdout } = runSeedDemo(dbPath, ["--check"]);
    const firstLine = stdout.split("\n").find((l) => l.trim().length > 0) ?? "";
    expect(firstLine).toMatch(/Mode:\s+CHECK/);
  });

  it("does not insert any rows into the orders table", () => {
    const { dbPath } = makeTempDb();
    const before = countOrderRows(dbPath);
    runSeedDemo(dbPath, ["--check"]);
    const after = countOrderRows(dbPath);
    expect(after).toBe(before);
  });

  it("does not modify the database file (mtime unchanged)", () => {
    const { dbPath } = makeTempDb();
    const mtimeBefore = statSync(dbPath).mtimeMs;
    runSeedDemo(dbPath, ["--check"]);
    const mtimeAfter = statSync(dbPath).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);
  });

  it("lists every demo direction/status that would be seeded", () => {
    const { dbPath } = makeTempDb();
    const { stdout } = runSeedDemo(dbPath, ["--check"]);
    // The script should enumerate all 8 demo orders (5 unique status values).
    // We just verify the representative set is present.
    expect(stdout).toContain("direction=eth_to_xlm");
    expect(stdout).toContain("status=completed");
    expect(stdout).toContain("status=src_locked");
    expect(stdout).toContain("status=announced");
  });

  it("exits with code 0", () => {
    const { dbPath } = makeTempDb();
    const { status } = runSeedDemo(dbPath, ["--check"]);
    expect(status).toBe(0);
  });

  it("prints a 'Check complete' closing message directing operators to re-run without --check", () => {
    const { dbPath } = makeTempDb();
    const { stdout } = runSeedDemo(dbPath, ["--check"]);
    expect(stdout).toMatch(/[Cc]heck complete/);
    expect(stdout).not.toMatch(/--check/); // closing line shouldn't re-add the flag
  });
});

describe("seed-demo apply mode (control — verifies mutations do occur without --check)", () => {
  it("prints 'Mode: APPLY' as the first output line", () => {
    const { dbPath } = makeTempDb();
    const { stdout } = runSeedDemo(dbPath, []);
    const firstLine = stdout.split("\n").find((l) => l.trim().length > 0) ?? "";
    expect(firstLine).toMatch(/Mode:\s+APPLY/);
  });

  it("inserts rows when run without --check", () => {
    const { dbPath } = makeTempDb();
    const before = countOrderRows(dbPath);
    runSeedDemo(dbPath, []);
    const after = countOrderRows(dbPath);
    expect(after).toBeGreaterThan(before);
  });
});
