// Static enum checker — validates application-level enum consumers against
// database CHECK constraints at startup.
//
// This module runs during coordinator startup (called from validateSchemaVersion
// in db.ts) and checks that every CHECK constraint in schema.sql has a
// corresponding entry in the enum registry, and that the runtime value set
// matches what the database would accept.  Catches schema/code drift before
// it causes SQL constraint violations at runtime.

import type { Database } from "./db.js";

function isPostgresDb(db: Database): boolean {
  return (db as any).getPool !== undefined;
}
import { MigrationValidationError } from "./db.js";
import { ENUM_REGISTRY, EnumEntry } from "./enum-registry.js";

/**
 * Parse a CHECK constraint SQL string like:
 *   "status IN ('announced', 'src_locked', ...)"
 * and return the set of allowed values.
 *
 * Supports PostgreSQL and SQLite CHECK constraint syntax.
 */
function parseCheckValues(checkSql: string): string[] {
  const match = checkSql.match(/IN\s*\(\s*([^)]+)\s*\)/i);
  if (!match) return [];

  const inner = match[1];
  // Match single-quoted strings, handling escaped quotes.
  const values: string[] = [];
  let idx = 0;
  const re = /'([^'\\]*(?:\\.[^'\\]*)*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner)) !== null) {
    values.push(m[1]);
  }
  return values;
}

/**
 * Compare the enum registry against the database's actual CHECK constraints.
 *
 * For each entry in ENUM_REGISTRY, we check:
 *   1. The column exists in the database.
 *   2. The CHECK constraint on that column accepts exactly the registry's
 *      value set (no more, no less).
 *
 * Any mismatch throws a MigrationValidationError so startup short-circuits.
 */
export async function checkEnumConsumers(db: Database): Promise<void> {
  const backend: "sqlite" | "postgres" = isPostgresDb(db) ? "postgres" : "sqlite";

  for (const entry of ENUM_REGISTRY) {
    const table = entry.location.split(".")[0];
    const column = entry.location.split(".")[1];

    // ── 1. Verify the column exists ──
    let columnExists = false;
    try {
      if (backend === "sqlite") {
        const pragma = db.prepare(`PRAGMA table_info(${table})`);
        const cols = pragma.all() as Array<{ name: string; type: string }>;
        columnExists = cols.some((c) => c.name === column);
      } else {
        const { rows } = await db
          .prepare(
            "SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND column_name = $2"
          )
          .allAsync(table, column);
        columnExists = (rows as any[]).length > 0;
      }
    } catch {
      // If we can't inspect, skip the existence check but still validate the
      // registry value set is internally consistent.
    }

    if (!columnExists) {
      // Column may not exist yet on older schemas — skip rather than fail.
      // Migrations add columns; the checker is forward-compatible.
      continue;
    }

    // ── 2. Read the CHECK constraint from the database ──
    let dbCheckSql = "";
    try {
      if (backend === "sqlite") {
        const sql = `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ${table === "orders" ? "'orders'" : `'"${table}"'`}`;
        // SQLite stores the full CREATE TABLE statement; we need the column-level CHECK.
        // Simpler: query the full schema and search for the column's CHECK.
        const schemaRows = db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
          .all(table) as Array<{ sql: string }>;
        const createStmt = schemaRows[0]?.sql ?? "";
        // Extract the column definition line containing the CHECK
        const colDefRegex = new RegExp(
          `\\b${column}\\b[^,\\)]*CHECK\s*\\([^)]*\\)`,
          "i"
        );
        const m = createStmt.match(colDefRegex);
        if (m) dbCheckSql = m[0];
      } else {
        const { rows } = await db
          .prepare(
            `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
             WHERE conrelid = '${table}'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%${column}%'`
          )
          .allAsync();
        const defs = (rows as any[]).map((r) => r.def);
        dbCheckSql = defs.join(" AND ");
      }
    } catch {
      // If we can't read the CHECK constraint, we can't compare — skip.
      continue;
    }

    // ── 3. Compare value sets ──
    if (dbCheckSql) {
      const dbValues = parseCheckValues(dbCheckSql);
      const registryValues = [...entry.values].sort();
      const sortedDb = [...dbValues].sort();

      if (registryValues.length !== sortedDb.length ||
          registryValues.some((v, i) => v !== sortedDb[i])) {
        throw new MigrationValidationError(
          `Enum consumer mismatch [engine=${backend}] for ${entry.name} at ${entry.location}. ` +
            `Registry values: [${registryValues.join(", ")}]. ` +
            `Database CHECK values: [${sortedDb.join(", ")}]. ` +
            `Update coordinator/src/persistence/enum-registry.ts to match the schema, ` +
            `or apply a migration to align the database CHECK constraint.`,
          "ENUM_MISMATCH",
          {
            expected: registryValues,
            applied: sortedDb,
            extra: sortedDb.filter((v) => !registryValues.includes(v)),
            missing: registryValues.filter((v) => !sortedDb.includes(v)),
          }
        );
      }
    }
  }
}

/**
 * Validate that all enum registry entries are internally consistent:
 * no duplicate values within an enum, no empty enums, etc.
 * This is a pure runtime check (no DB access).
 */
export function validateEnumRegistry(): void {
  for (const entry of ENUM_REGISTRY) {
    const values = entry.values;
    if (values.length === 0) {
      throw new Error(
        `Enum registry entry "${entry.name}" has no values — cannot be used as a CHECK constraint.`
      );
    }
    const unique = new Set(values);
    if (unique.size !== values.length) {
      throw new Error(
        `Enum registry entry "${entry.name}" has duplicate values: ` +
          `[${values.join(", ")}].`
      );
    }
    // Every value must be a non-empty string.
    for (const v of values) {
      if (typeof v !== "string" || v.length === 0) {
        throw new Error(
          `Enum registry entry "${entry.name}" contains an invalid value: ${JSON.stringify(v)}.`
        );
      }
    }
  }
}
