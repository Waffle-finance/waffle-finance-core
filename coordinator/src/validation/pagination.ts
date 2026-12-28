/**
 * Shared validated page-size policy for all paginated coordinator routes.
 *
 * Enforces explicit default and maximum bounds before any query hits
 * persistence. Invalid inputs (empty strings, negatives, zero, fractional
 * numbers, nonnumeric strings, booleans, arrays, and values exceeding the
 * documented maximum) are rejected with actionable error messages rather than
 * silently clamped.
 */

import { z } from "zod";

export interface PageSizePolicy {
  /** Query-string or body parameter name used in error messages. */
  readonly param: string;
  /** Default page size applied when the parameter is omitted. */
  readonly defaultSize: number;
  /** Inclusive upper bound enforced before issuing a query. */
  readonly maxSize: number;
}

export const PAGINATION_POLICY = {
  ordersHistory: { param: "limit", defaultSize: 50, maxSize: 200 },
  auditQuery: { param: "limit", defaultSize: 100, maxSize: 1000 },
  auditTail: { param: "n", defaultSize: 50, maxSize: 500 },
  auditExport: { param: "pageSize", defaultSize: 500, maxSize: 1000 },
  orderExport: { param: "limit", defaultSize: 100, maxSize: 1000 },
} as const satisfies Record<string, PageSizePolicy>;

export type PageSizeParseResult =
  | { ok: true; value: number }
  | { ok: false; message: string };

export type NonNegativeIntParseResult =
  | { ok: true; value: number | undefined }
  | { ok: false; message: string };

const INTEGER_PATTERN = /^-?\d+$/;

function invalidTypeMessage(policy: PageSizePolicy): string {
  return `${policy.param} must be an integer between 1 and ${policy.maxSize}`;
}

/**
 * Strictly parse and validate a page-size value against a {@link PageSizePolicy}.
 *
 * - `undefined` resolves to `policy.defaultSize`.
 * - Rejects empty/whitespace strings, arrays, booleans, null, floats,
 *   scientific notation, nonnumeric strings, zero, negative values, and any
 *   value greater than `policy.maxSize`.
 */
export function parsePageSize(raw: unknown, policy: PageSizePolicy): PageSizeParseResult {
  if (raw === undefined) {
    return { ok: true, value: policy.defaultSize };
  }

  let n: number;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      return { ok: false, message: invalidTypeMessage(policy) };
    }
    n = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || !INTEGER_PATTERN.test(trimmed)) {
      return { ok: false, message: invalidTypeMessage(policy) };
    }
    n = Number(trimmed);
    if (!Number.isSafeInteger(n)) {
      return { ok: false, message: invalidTypeMessage(policy) };
    }
  } else {
    return { ok: false, message: invalidTypeMessage(policy) };
  }

  if (n < 1) {
    return {
      ok: false,
      message: `${policy.param} must be at least 1 (got ${n}; allowed range is 1-${policy.maxSize})`,
    };
  }

  if (n > policy.maxSize) {
    return {
      ok: false,
      message: `${policy.param} must not exceed ${policy.maxSize} (got ${n}; allowed range is 1-${policy.maxSize})`,
    };
  }

  return { ok: true, value: n };
}

/**
 * Strictly parse an optional non-negative integer query parameter (e.g. `offset`).
 */
export function parseStrictNonNegativeInt(
  raw: unknown,
  paramName: string,
): NonNegativeIntParseResult {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }

  let n: number;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      return { ok: false, message: `${paramName} must be a non-negative integer` };
    }
    n = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || !INTEGER_PATTERN.test(trimmed)) {
      return { ok: false, message: `${paramName} must be a non-negative integer` };
    }
    n = Number(trimmed);
    if (!Number.isSafeInteger(n)) {
      return { ok: false, message: `${paramName} must be a non-negative integer` };
    }
  } else {
    return { ok: false, message: `${paramName} must be a non-negative integer` };
  }

  if (n < 0) {
    return { ok: false, message: `${paramName} must be a non-negative integer (got ${n})` };
  }

  return { ok: true, value: n === 0 ? 0 : n };
}

/**
 * Build an optional Zod schema enforcing `policy` strictly without coercing
 * booleans, arrays, or malformed strings.
 *
 * Returns `undefined` when omitted so callers can preserve their optional
 * filter object shape while still enforcing `policy.defaultSize` as the fallback.
 */
export function optionalPageSizeSchema(policy: PageSizePolicy) {
  return z.unknown().optional().transform((val, ctx) => {
    if (val === undefined) return undefined;
    const result = parsePageSize(val, policy);
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.message,
      });
      return z.NEVER;
    }
    return result.value;
  });
}
