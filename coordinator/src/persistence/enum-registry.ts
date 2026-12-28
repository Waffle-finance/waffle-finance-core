// Canonical enum registry for application-level consumers of database
// CHECK constraints.
//
// This module is the single source of truth mapping every database CHECK
// constraint on enum-ish TEXT columns to the corresponding TypeScript type
// and runtime value set.  It serves two purposes:
//
//   1. Application code imports from here instead of hardcoding enum
//      values, so a change to a DB CHECK constraint ripples through the
//      codebase at compile time (type mismatch) rather than failing at
//      runtime (SQL constraint violation).
//
//   2. The static checker (enum-checker.ts) validates at startup that the
//      values the application actually writes match the DB CHECK
//      constraints, catching schema/code drift before it corrupts data.
//
// Every enum here mirrors a CHECK constraint in coordinator/src/persistence
// /schema.sql and the corresponding migration files.  When a migration adds
// or removes a value, update both the CHECK constraint AND this registry.

export type OrderStatus =
  | "announced"
  | "src_locked"
  | "dst_locked"
  | "secret_revealed"
  | "completed"
  | "refunded"
  | "failed"
  | "expired";

export const ORDER_STATUSES: readonly OrderStatus[] = [
  "announced",
  "src_locked",
  "dst_locked",
  "secret_revealed",
  "completed",
  "refunded",
  "failed",
  "expired",
] as const;

export type Chain = "ethereum" | "stellar" | "solana";

export const CHAINS: readonly Chain[] = ["ethereum", "stellar", "solana"] as const;

export type Direction =
  | "eth_to_xlm"
  | "xlm_to_eth"
  | "eth_to_sol"
  | "sol_to_eth";

export const DIRECTIONS: readonly Direction[] = [
  "eth_to_xlm",
  "xlm_to_eth",
  "eth_to_sol",
  "sol_to_eth",
] as const;

export type SorobanRecoveryMarker = "clean" | "pending_replay" | "recovering";

export const SOROBAN_RECOVERY_MARKERS: readonly SorobanRecoveryMarker[] = [
  "clean",
  "pending_replay",
  "recovering",
] as const;

// ── Canonical registry ──────────────────────────────────────────────────────

/**
 * A single entry in the enum registry.  `checkSql` is the exact CHECK
 * constraint text from schema.sql so the static checker can compare the
 * database schema against the runtime value set.
 */
export interface EnumEntry {
  /** Human-readable name of the enum (used in error messages). */
  name: string;
  /** The SQL column/table this CHECK constraint applies to. */
  location: string;
  /** The CHECK constraint SQL text, e.g. "status IN ('announced', ...)". */
  checkSql: string;
  /** The canonical runtime value set. */
  values: readonly string[];
  /** TypeScript type name (for documentation / codegen). */
  tsType: string;
}

/**
 * All canonical enum entries.  Add a new entry here whenever a new CHECK
 * constraint is added to schema.sql or a migration.
 */
export const ENUM_REGISTRY: readonly EnumEntry[] = [
  {
    name: "OrderStatus",
    location: "orders.status",
    checkSql: "status IN ('announced', 'src_locked', 'dst_locked', 'secret_revealed', 'completed', 'refunded', 'failed', 'expired')",
    values: ORDER_STATUSES,
    tsType: "OrderStatus",
  },
  {
    name: "Chain",
    location: "orders.src_chain / orders.dst_chain / chain_cursors.chain / resolver_heartbeats.chain",
    checkSql: "chain IN ('ethereum', 'stellar', 'solana')",
    values: CHAINS,
    tsType: "Chain",
  },
  {
    name: "Direction",
    location: "orders.direction",
    checkSql: "direction IN ('eth_to_xlm', 'xlm_to_eth', 'eth_to_sol', 'sol_to_eth')",
    values: DIRECTIONS,
    tsType: "Direction",
  },
  {
    name: "SorobanRecoveryMarker",
    location: "soroban_checkpoints.recovery_marker",
    checkSql: "recovery_marker IN ('clean', 'pending_replay', 'recovering')",
    values: SOROBAN_RECOVERY_MARKERS,
    tsType: "SorobanRecoveryMarker",
  },
] as const;

/**
 * Look up an enum entry by name.
 */
export function getEnumEntry(name: string): EnumEntry | undefined {
  return ENUM_REGISTRY.find((e) => e.name === name);
}

/**
 * Validate that a value belongs to a given enum.  Returns the value if valid,
 * throws otherwise.  Use at persistence boundaries before writing to the DB.
 */
export function assertEnumValue<T extends string>(
  entry: EnumEntry,
  value: T,
  context: string
): T {
  if (!entry.values.includes(value as string)) {
    throw new Error(
      `Invalid ${entry.name} value "${value}" at ${context}. ` +
        `Allowed values: [${entry.values.join(", ")}]. ` +
        `Check constraint at ${entry.location}: ${entry.checkSql}.`
    );
  }
  return value;
}
