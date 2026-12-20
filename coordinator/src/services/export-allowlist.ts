/**
 * @file export-allowlist.ts
 *
 * Explicit allowlist for the coordinator order export schema.
 *
 * ## Why this exists
 *
 * `OrderLifecycleExport` is built from `OrderRow`, which carries sensitive
 * and internal fields (preimage, preimage_enc_version, internal row ID,
 * per-chain cursor positions, cancellation audit fields, …).  As the schema
 * evolves, a new column added to `OrderRow` or a new audit-event payload
 * key could silently appear in export payloads.
 *
 * This module makes the allowed set explicit: every top-level key and every
 * nested key that may appear in an exported payload is listed here.
 * `assertExportPayloadClean` walks a serialized export object and throws
 * (or returns violations) if any key outside the allowlist is present.
 * The companion test file runs this check against fixture exports so a
 * schema migration that adds a secret field fails CI before it ships.
 *
 * ## Allowlist design
 *
 * Fields are classified into three groups:
 *  - PUBLIC      — safe to export; directly useful to auditors and operators.
 *  - INTERNAL    — operational metadata not useful outside the coordinator.
 *  - SECRET      — must never appear in any export payload.
 *
 * Only PUBLIC fields are on the allowlist.  INTERNAL and SECRET fields are
 * explicitly enumerated in `DENIED_EXPORT_FIELDS` so the check can emit a
 * precise message when a denied field is found.
 *
 * ## Nested payloads
 *
 * Lifecycle event `payload` objects are freeform records sourced from the
 * audit log.  They are covered by `omitPreimages` in `order-export.ts`, but
 * that filter only removes keys matching `/preimage|secret/i`.  This module
 * provides a second, independent check that runs at the HTTP layer boundary,
 * verifying the entire serialized payload tree is clean before it leaves the
 * process.
 */

// ── Denied field registry ─────────────────────────────────────────────────────

/**
 * Fields that must never appear in an export payload, categorised by why
 * they are denied.  Used to produce actionable error messages.
 */
export const DENIED_EXPORT_FIELDS: ReadonlyMap<string, string> = new Map([
  // Secret material
  ["preimage",        "SECRET — raw preimage must never be exported"],
  ["secret",          "SECRET — raw secret material must never be exported"],
  ["secretKey",       "SECRET — secret key material must never be exported"],
  ["encKey",          "SECRET — encryption key must never be exported"],
  ["secretStorageKey","SECRET — storage encryption key must never be exported"],
  ["privateKey",      "SECRET — private key must never be exported"],
  ["mnemonic",        "SECRET — mnemonic must never be exported"],
  ["seed",            "SECRET — seed material must never be exported"],

  // Internal storage fields that have no meaning outside the coordinator DB
  ["preimageEncVersion", "INTERNAL — encryption version tag is a storage implementation detail"],
  ["id",                 "INTERNAL — raw database row ID must not be exported (use orderId/publicId)"],
  ["lastEthBlock",       "INTERNAL — per-order chain cursor is an internal reconciler field"],
  ["lastSorobanLedger",  "INTERNAL — per-order chain cursor is an internal reconciler field"],
  ["lastSolanaSlot",     "INTERNAL — per-order chain cursor is an internal reconciler field"],
]);

// ── Top-level export key allowlist ────────────────────────────────────────────

/**
 * Every key that may appear at the top level of an `OrderLifecycleExport`
 * object.  Any key not in this set is a violation.
 */
export const EXPORT_TOP_LEVEL_ALLOWLIST: ReadonlySet<string> = new Set([
  "orderId",
  "status",
  "direction",
  "hashlock",
  "srcChain",
  "dstChain",
  "secret",
  "timestamps",
  "events",
]);

/**
 * Every key that may appear inside the `srcChain` / `dstChain` nested objects
 * of an `OrderLifecycleExport`.
 */
export const EXPORT_CHAIN_DETAIL_ALLOWLIST: ReadonlySet<string> = new Set([
  "chain",
  "address",
  "asset",
  "amount",
  "safetyDeposit",   // srcChain only
  "orderId",
  "lockTx",
  "lockBlock",
  "timelock",
  "resolver",        // dstChain only
]);

/**
 * Every key that may appear inside the `secret` nested object.
 */
export const EXPORT_SECRET_OBJECT_ALLOWLIST: ReadonlySet<string> = new Set([
  "revealed",
  "preimage",   // allowed here — but its value MUST be null; checked separately
  "revealedTx",
]);

/**
 * Every key that may appear inside the `timestamps` nested object.
 */
export const EXPORT_TIMESTAMPS_ALLOWLIST: ReadonlySet<string> = new Set([
  "createdAt",
  "updatedAt",
  "archivedAt",
]);

/**
 * Every key that may appear inside a lifecycle `event` object.
 */
export const EXPORT_EVENT_ALLOWLIST: ReadonlySet<string> = new Set([
  "type",
  "timestamp",
  "payload",
  "requestId",
]);

// ── Violation type ────────────────────────────────────────────────────────────

export interface ExportViolation {
  /** JSON pointer–style path to the offending key (e.g. "events[2].payload.preimage"). */
  path: string;
  /** The offending key name. */
  key: string;
  /** Why this key is denied, or "NOT_IN_ALLOWLIST" if it is simply unrecognised. */
  reason: string;
}

// ── Allowlist checker ─────────────────────────────────────────────────────────

/**
 * Recursively check a plain object against the allowed key sets and the
 * denied field registry.
 *
 * Returns the full list of violations found.  An empty array means the object
 * is clean.  Call `assertExportPayloadClean` when you want an exception
 * instead.
 *
 * @param obj    The parsed export object to verify.
 * @param path   JSON pointer prefix used in violation paths (pass `""` for root).
 */
export function findExportViolations(
  obj: unknown,
  path = "",
): ExportViolation[] {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return [];
  }

  const violations: ExportViolation[] = [];
  const record = obj as Record<string, unknown>;

  // --- Top level of an OrderLifecycleExport ---
  if (path === "") {
    for (const key of Object.keys(record)) {
      const keyPath = key;
      if (DENIED_EXPORT_FIELDS.has(key)) {
        violations.push({ path: keyPath, key, reason: DENIED_EXPORT_FIELDS.get(key)! });
      } else if (!EXPORT_TOP_LEVEL_ALLOWLIST.has(key)) {
        violations.push({ path: keyPath, key, reason: "NOT_IN_ALLOWLIST" });
      }
    }

    // Recurse into known nested objects
    if (record["srcChain"] != null) {
      violations.push(...checkChainDetail(record["srcChain"], "srcChain"));
    }
    if (record["dstChain"] != null) {
      violations.push(...checkChainDetail(record["dstChain"], "dstChain"));
    }
    if (record["secret"] != null) {
      violations.push(...checkSecretObject(record["secret"], "secret"));
    }
    if (record["timestamps"] != null) {
      violations.push(...checkTimestamps(record["timestamps"], "timestamps"));
    }
    if (Array.isArray(record["events"])) {
      (record["events"] as unknown[]).forEach((ev, i) => {
        violations.push(...checkEvent(ev, `events[${i}]`));
      });
    }

    return violations;
  }

  // --- Fallback: deep-scan for denied field names in unrecognised nested objects ---
  return deepScanDenied(record, path);
}

function checkChainDetail(obj: unknown, basePath: string): ExportViolation[] {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [];
  const violations: ExportViolation[] = [];
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const keyPath = `${basePath}.${key}`;
    if (DENIED_EXPORT_FIELDS.has(key)) {
      violations.push({ path: keyPath, key, reason: DENIED_EXPORT_FIELDS.get(key)! });
    } else if (!EXPORT_CHAIN_DETAIL_ALLOWLIST.has(key)) {
      violations.push({ path: keyPath, key, reason: "NOT_IN_ALLOWLIST" });
    }
  }
  return violations;
}

function checkSecretObject(obj: unknown, basePath: string): ExportViolation[] {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [];
  const violations: ExportViolation[] = [];
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const keyPath = `${basePath}.${key}`;
    if (!EXPORT_SECRET_OBJECT_ALLOWLIST.has(key)) {
      const reason = DENIED_EXPORT_FIELDS.get(key) ?? "NOT_IN_ALLOWLIST";
      violations.push({ path: keyPath, key, reason });
    }
  }
  // The `preimage` field is on the allowlist but its value MUST be null.
  if ("preimage" in record && record["preimage"] !== null) {
    violations.push({
      path: `${basePath}.preimage`,
      key: "preimage",
      reason: "SECRET — preimage field is allowed in secret object but must always be null",
    });
  }
  return violations;
}

function checkTimestamps(obj: unknown, basePath: string): ExportViolation[] {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [];
  const violations: ExportViolation[] = [];
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    if (!EXPORT_TIMESTAMPS_ALLOWLIST.has(key)) {
      const reason = DENIED_EXPORT_FIELDS.get(key) ?? "NOT_IN_ALLOWLIST";
      violations.push({ path: `${basePath}.${key}`, key, reason });
    }
  }
  return violations;
}

function checkEvent(obj: unknown, basePath: string): ExportViolation[] {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [];
  const violations: ExportViolation[] = [];
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const keyPath = `${basePath}.${key}`;
    if (!EXPORT_EVENT_ALLOWLIST.has(key)) {
      const reason = DENIED_EXPORT_FIELDS.get(key) ?? "NOT_IN_ALLOWLIST";
      violations.push({ path: keyPath, key, reason });
    }
  }
  // Deep-scan the payload sub-object for denied fields
  if (record["payload"] != null) {
    violations.push(...deepScanDenied(record["payload"], `${basePath}.payload`));
  }
  return violations;
}

/**
 * Recursively scan an arbitrary object for denied field names.
 * Used for event payload objects whose structure is freeform.
 * Stops recursion at depth 8 to bound cost on pathological inputs.
 */
function deepScanDenied(
  obj: unknown,
  basePath: string,
  depth = 0,
): ExportViolation[] {
  if (depth > 8) return [];
  if (obj === null || typeof obj !== "object") return [];

  const violations: ExportViolation[] = [];

  if (Array.isArray(obj)) {
    obj.forEach((item, i) => {
      violations.push(...deepScanDenied(item, `${basePath}[${i}]`, depth + 1));
    });
    return violations;
  }

  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const keyPath = `${basePath}.${key}`;
    if (DENIED_EXPORT_FIELDS.has(key)) {
      violations.push({ path: keyPath, key, reason: DENIED_EXPORT_FIELDS.get(key)! });
    } else {
      violations.push(...deepScanDenied(record[key], keyPath, depth + 1));
    }
  }
  return violations;
}

// ── Assertion helper ──────────────────────────────────────────────────────────

/**
 * Assert that a parsed export payload contains no denied or unrecognised
 * fields.  Throws an `ExportAllowlistViolationError` listing every violation
 * if any are found.
 *
 * Usage in the HTTP route layer:
 * ```ts
 * assertExportPayloadClean(lifecycle);
 * res.json(lifecycle);
 * ```
 */
export function assertExportPayloadClean(obj: unknown): void {
  const violations = findExportViolations(obj);
  if (violations.length > 0) {
    throw new ExportAllowlistViolationError(violations);
  }
}

/**
 * Thrown when `assertExportPayloadClean` finds fields outside the allowlist.
 */
export class ExportAllowlistViolationError extends Error {
  constructor(public readonly violations: ExportViolation[]) {
    const summary = violations
      .map((v) => `${v.path} (${v.reason})`)
      .join("; ");
    super(`Export payload contains disallowed fields: ${summary}`);
    this.name = "ExportAllowlistViolationError";
  }
}
