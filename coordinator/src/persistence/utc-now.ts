// UTC timestamp normalization utilities for persistence boundaries.
//
// All timestamps stored in the WaffleFinance coordinator database are unix
// seconds (seconds since the Unix epoch, 1970-01-01T00:00:00Z).  Unix
// seconds are inherently UTC — there is no timezone component — so storing
// them as integers already satisfies the "UTC everywhere" rule.  This module
// provides a single source of truth for generating and normalizing timestamps
// so that every persistence boundary (SQL defaults, TypeScript call sites,
// test round-trips) uses the same UTC rule.

/**
 * Return the current UTC time as unix seconds (integer).
 *
 * `Date.now()` is always UTC regardless of the host timezone, so dividing by
 * 1000 and flooring yields a correct UTC unix timestamp.  This is the
 * canonical way to generate a timestamp for persistence.
 */
export function utcNowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Normalize a timestamp value to UTC unix seconds.
 *
 * Accepts:
 *  - `number` — treated as unix seconds; returned as-is after a finite check.
 *  - `Date` — converted via `getTime() / 1000`.
 *  - `string` — parsed via `new Date(string)`; must be a valid ISO-8601 or
 *    parseable date string.
 *  - `null`/`undefined` — returns `utcNowSeconds()`.
 *
 * Throws on invalid input so callers never silently store a bad timestamp.
 */
export function normalizeTimestamp(
  value: number | Date | string | null | undefined
): number {
  if (value === null || value === undefined) {
    return utcNowSeconds();
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid timestamp: ${value} is not a finite number`);
    }
    return Math.floor(value);
  }

  if (value instanceof Date) {
    const ms = value.getTime();
    if (isNaN(ms)) {
      throw new Error("Invalid timestamp: Date is invalid");
    }
    return Math.floor(ms / 1000);
  }

  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (isNaN(ms)) {
      throw new Error(`Invalid timestamp string: ${value}`);
    }
    return Math.floor(ms / 1000);
  }

  throw new Error(
    `Invalid timestamp: expected number | Date | string | null, got ${typeof value}`
  );
}

/**
 * SQL fragment for the current UTC timestamp, usable in SQLite DEFAULT
 * clauses and UPDATE statements.  Equivalent to `utcNowSeconds()` but
 * evaluated by the database engine so the value reflects the transaction
 * time rather than the client-side time.
 *
 * SQLite: `CAST(strftime('%s','now') AS INTEGER)` — strftime('%s') returns
 *   UTC unix seconds regardless of the connection timezone.
 * Postgres: `CAST(EXTRACT(EPOCH FROM NOW()) AS INTEGER)` — NOW() returns
 *   the transaction start time in UTC.
 */
export const utcNowSql = "CAST(strftime('%s','now') AS INTEGER)";
