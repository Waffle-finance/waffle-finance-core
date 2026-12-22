/**
 * Versioned, context-bound opaque pagination cursors.
 *
 * Cursors bind a pagination position (`pos`) to a deterministic SHA-256
 * fingerprint (`ctx`) of the normalized query scope, filters, and ordering.
 * Clients treat the returned string as opaque: raw filter values are never
 * embedded in the cursor payload, and reusing a cursor with an incompatible
 * filter or ordering context throws {@link InvalidCursorError}.
 *
 * Because the fingerprint is derived purely from `CURSOR_FORMAT_VERSION` and
 * the canonicalized query context (with no random salt), valid cursors remain
 * stable across deployments that keep the same format version.
 *
 * Optional HMAC-SHA256 signing and key rotation are supported via
 * {@link CursorSigningConfig}: signatures are created with `currentKey` and
 * verified against `[currentKey, ...previousKeys]` using constant-time
 * comparison.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Current wire format version embedded in every encoded cursor. */
export const CURSOR_FORMAT_VERSION = 1;

export type InvalidCursorReason =
  | "empty"
  | "malformed"
  | "unsupported_version"
  | "context_mismatch"
  | "invalid_signature";

export class InvalidCursorError extends Error {
  public readonly reason: InvalidCursorReason;

  constructor(reason: InvalidCursorReason, message: string) {
    super(message);
    this.name = "InvalidCursorError";
    this.reason = reason;
  }
}

export interface CursorSigningConfig {
  /** Active secret used to sign newly generated cursors and verify incoming cursors. */
  currentKey?: string;
  /** Previous secrets accepted for verification only during key rotation windows. */
  previousKeys?: readonly string[];
}

export interface OrderHistoryCursorPosition {
  createdAt: number;
  id: number;
}

export interface OrderHistoryCursorFilterContext {
  status?: string | null;
  direction?: string | null;
  sort?: string | null;
  createdAfter?: number | null;
  createdBefore?: number | null;
}

export interface OrderHistoryCursorContext extends OrderHistoryCursorFilterContext {
  scope: "orders_history";
  address: string;
}

export interface AuditCursorPosition {
  afterId: number;
}

export interface AuditCursorContext {
  scope: "audit";
  orderId?: string | null;
  eventTypes?: readonly string[] | null;
  since?: number | null;
  until?: number | null;
}

export type CursorQueryContext = OrderHistoryCursorContext | AuditCursorContext;

interface CursorEnvelope<TPos> {
  v: number;
  ctx: string;
  pos: TPos;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const DEFAULT_ORDERS_SORT = "created_at_desc";

function toBase64Url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

function fromBase64Url(str: string): Buffer {
  if (!BASE64URL_PATTERN.test(str)) {
    throw new InvalidCursorError("malformed", "Invalid cursor: malformed encoding");
  }
  const padded = str + "===".slice((str.length + 3) % 4);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(base64, "base64");
}

function canonicalizeValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeValue(record[key]);
    }
    return sorted;
  }
  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function constantTimeEqualsString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Normalize an orders-history query context so omitted and explicit defaults match. */
export function normalizeOrderHistoryContext(
  context: OrderHistoryCursorContext,
): Record<string, unknown> {
  return {
    scope: "orders_history",
    address: context.address.toLowerCase(),
    status: context.status ?? null,
    direction: context.direction ?? null,
    sort: context.sort ?? DEFAULT_ORDERS_SORT,
    createdAfter: context.createdAfter ?? null,
    createdBefore: context.createdBefore ?? null,
  };
}

/** Normalize an audit query context so equivalent eventType lists share one fingerprint. */
export function normalizeAuditContext(
  context: AuditCursorContext,
): Record<string, unknown> {
  const normalizedEventTypes =
    context.eventTypes && context.eventTypes.length > 0
      ? [...new Set(context.eventTypes)].sort()
      : null;

  return {
    scope: "audit",
    orderId: context.orderId ?? null,
    eventTypes: normalizedEventTypes,
    since: context.since ?? null,
    until: context.until ?? null,
  };
}

function normalizeContext(context: CursorQueryContext): Record<string, unknown> {
  if (context.scope === "orders_history") {
    return normalizeOrderHistoryContext(context);
  }
  return normalizeAuditContext(context);
}

/** Compute a deterministic, versioned SHA-256 fingerprint for a query context. */
export function fingerprintQueryContext(
  context: CursorQueryContext,
  version = CURSOR_FORMAT_VERSION,
): string {
  const payload = stableStringify({
    v: version,
    context: normalizeContext(context),
  });
  const digest = createHash("sha256").update(payload, "utf8").digest();
  return toBase64Url(digest);
}

function signPayload(payloadB64: string, key: string): string {
  const sig = createHmac("sha256", key).update(payloadB64, "utf8").digest();
  return toBase64Url(sig);
}

function verifySignature(
  payloadB64: string,
  signatureB64: string,
  signing: CursorSigningConfig,
): boolean {
  const candidateKeys: string[] = [];
  if (signing.currentKey) candidateKeys.push(signing.currentKey);
  if (signing.previousKeys) {
    for (const prev of signing.previousKeys) {
      if (prev) candidateKeys.push(prev);
    }
  }
  for (const key of candidateKeys) {
    const expected = signPayload(payloadB64, key);
    if (constantTimeEqualsString(signatureB64, expected)) {
      return true;
    }
  }
  return false;
}

function hasSigningKeys(signing?: CursorSigningConfig): signing is CursorSigningConfig {
  if (!signing) return false;
  if (signing.currentKey) return true;
  return Boolean(signing.previousKeys && signing.previousKeys.some(Boolean));
}

function encodeEnvelope<TPos>(
  pos: TPos,
  context: CursorQueryContext,
  signing?: CursorSigningConfig,
): string {
  const envelope: CursorEnvelope<TPos> = {
    v: CURSOR_FORMAT_VERSION,
    ctx: fingerprintQueryContext(context, CURSOR_FORMAT_VERSION),
    pos,
  };
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(envelope), "utf8"));
  if (signing?.currentKey) {
    return `${payloadB64}.${signPayload(payloadB64, signing.currentKey)}`;
  }
  return payloadB64;
}

function decodeEnvelope(
  cursor: string,
  context: CursorQueryContext,
  signing?: CursorSigningConfig,
): unknown {
  if (typeof cursor !== "string" || cursor.trim() === "") {
    throw new InvalidCursorError("empty", "Invalid cursor: empty string is not a valid cursor");
  }

  const parts = cursor.split(".");
  if (parts.length > 2) {
    throw new InvalidCursorError("malformed", "Invalid cursor: unexpected cursor structure");
  }

  const payloadB64 = parts[0]!;
  const signatureB64 = parts.length === 2 ? parts[1] : undefined;

  if (hasSigningKeys(signing)) {
    if (!signatureB64 || !BASE64URL_PATTERN.test(signatureB64)) {
      throw new InvalidCursorError("invalid_signature", "Invalid cursor: missing or malformed signature");
    }
    if (!verifySignature(payloadB64, signatureB64, signing)) {
      throw new InvalidCursorError("invalid_signature", "Invalid cursor: signature verification failed");
    }
  } else if (signatureB64 !== undefined) {
    throw new InvalidCursorError("invalid_signature", "Invalid cursor: unexpected cursor signature");
  }

  let parsed: unknown;
  try {
    const json = fromBase64Url(payloadB64).toString("utf8");
    parsed = JSON.parse(json);
  } catch (err) {
    if (err instanceof InvalidCursorError) throw err;
    throw new InvalidCursorError("malformed", "Invalid cursor: malformed cursor payload");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidCursorError("malformed", "Invalid cursor: payload must be an object");
  }

  const record = parsed as Record<string, unknown>;
  if (record["v"] !== CURSOR_FORMAT_VERSION) {
    throw new InvalidCursorError(
      "unsupported_version",
      "Invalid cursor: unsupported cursor format version",
    );
  }

  const ctx = record["ctx"];
  if (typeof ctx !== "string" || ctx.length === 0) {
    throw new InvalidCursorError("malformed", "Invalid cursor: missing query context fingerprint");
  }

  const expectedCtx = fingerprintQueryContext(context, CURSOR_FORMAT_VERSION);
  if (!constantTimeEqualsString(ctx, expectedCtx)) {
    throw new InvalidCursorError(
      "context_mismatch",
      "Invalid cursor: cursor does not match the current query filters or ordering",
    );
  }

  return record["pos"];
}

/** Encode an opaque, context-bound orders-history cursor. */
export function encodeOrderHistoryCursor(
  position: OrderHistoryCursorPosition,
  context: OrderHistoryCursorContext,
  signing?: CursorSigningConfig,
): string {
  return encodeEnvelope(
    { createdAt: position.createdAt, id: position.id },
    context,
    signing,
  );
}

/** Decode and validate an orders-history cursor against its query context. */
export function decodeOrderHistoryCursor(
  cursor: string,
  context: OrderHistoryCursorContext,
  signing?: CursorSigningConfig,
): OrderHistoryCursorPosition {
  const pos = decodeEnvelope(cursor, context, signing);
  if (pos === null || typeof pos !== "object" || Array.isArray(pos)) {
    throw new InvalidCursorError(
      "malformed",
      "Invalid cursor format: missing or invalid createdAt/id",
    );
  }
  const record = pos as Record<string, unknown>;
  const createdAt = record["createdAt"];
  const id = record["id"];
  if (
    typeof createdAt !== "number" ||
    typeof id !== "number" ||
    !Number.isSafeInteger(createdAt) ||
    !Number.isSafeInteger(id) ||
    createdAt < 0 ||
    id < 0
  ) {
    throw new InvalidCursorError(
      "malformed",
      "Invalid cursor format: missing or invalid createdAt/id",
    );
  }
  return { createdAt, id };
}

/** Encode an opaque, context-bound audit cursor. */
export function encodeAuditCursor(
  position: AuditCursorPosition,
  context: AuditCursorContext,
  signing?: CursorSigningConfig,
): string {
  return encodeEnvelope({ afterId: position.afterId }, context, signing);
}

/** Decode and validate an audit cursor against its query context. */
export function decodeAuditCursor(
  cursor: string,
  context: AuditCursorContext,
  signing?: CursorSigningConfig,
): AuditCursorPosition {
  const pos = decodeEnvelope(cursor, context, signing);
  if (pos === null || typeof pos !== "object" || Array.isArray(pos)) {
    throw new InvalidCursorError(
      "malformed",
      "Invalid cursor format: missing or invalid afterId",
    );
  }
  const record = pos as Record<string, unknown>;
  const afterId = record["afterId"];
  if (typeof afterId !== "number" || !Number.isSafeInteger(afterId) || afterId < 0) {
    throw new InvalidCursorError(
      "malformed",
      "Invalid cursor format: missing or invalid afterId",
    );
  }
  return { afterId };
}
