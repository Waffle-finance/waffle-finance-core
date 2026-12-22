import pino, { type Logger } from "pino";

let logger: Logger | null = null;

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_STRING_LENGTH = 2048;
const DEFAULT_MAX_ARRAY_LENGTH = 50;
const DEFAULT_MAX_KEYS = 100;
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024;

const REDACTED = "[REDACTED]";

/**
 * Resolver-specific sensitive field names (matched case-insensitively,
 * ignoring separators such as `_` and `-`).
 */
const RESOLVER_SENSITIVE_FIELDS = [
  "preimage",
  "secret",
  "secrets",
  "privatekey",
  "resolversecret",
  "resolversecrets",
  "walletaddress",
  "wallet",
  "address",
  "fromaddress",
  "toaddress",
  "recipient",
  "sender",
  "rawpayload",
  "rawproviderpayload",
  "rawresponse",
  "providerresponse",
  "providerpayload",
  "rawbody",
  "body",
  "authorization",
  "cookie",
  "setcookie",
  "password",
  "passphrase",
  "mnemonic",
  "seed",
  "apikey",
  "accesstoken",
  "refreshtoken",
  "token",
  "signature",
  "signedpayload",
  "encryptedpayload",
];

/**
 * Safe correlation fields that are always preserved (never redacted),
 * even if they happen to match a sensitive pattern.
 */
const SAFE_CORRELATION_FIELDS = [
  "chain",
  "chainid",
  "orderid",
  "txhash",
  "transactionhash",
  "requestid",
  "correlationid",
  "traceid",
  "spanid",
  "resolverid",
  "eventid",
  "blocknumber",
  "logindex",
];

const SENSITIVE_FIELD_SET = new Set(RESOLVER_SENSITIVE_FIELDS);
const SAFE_CORRELATION_SET = new Set(SAFE_CORRELATION_FIELDS);

export interface SanitizeOptions {
  maxDepth?: number;
  maxStringLength?: number;
  maxArrayLength?: number;
  maxKeys?: number;
  maxPayloadBytes?: number;
}

export interface SanitizeResult<T = unknown> {
  value: T;
  truncated: boolean;
  redacted: boolean;
  truncationPaths: string[];
}

function normalizeFieldName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSafeCorrelationField(name: string): boolean {
  return SAFE_CORRELATION_SET.has(normalizeFieldName(name));
}

function isSensitiveField(name: string): boolean {
  const normalized = normalizeFieldName(name);
  if (SAFE_CORRELATION_SET.has(normalized)) {
    return false;
  }
  if (SENSITIVE_FIELD_SET.has(normalized)) {
    return true;
  }
  // Substring match for compound names like `userWalletAddress` or `rawProviderPayload`.
  for (const sensitive of SENSITIVE_FIELD_SET) {
    if (normalized.includes(sensitive)) {
      return true;
    }
  }
  return false;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function truncateString(
  value: string,
  maxLength: number,
  path: string,
  state: { truncated: boolean; truncationPaths: string[] }
): string {
  if (value.length <= maxLength) {
    return value;
  }
  state.truncated = true;
  state.truncationPaths.push(path);
  const omitted = value.length - maxLength;
  return `${value.slice(0, maxLength)}...[TRUNCATED ${omitted} chars]`;
}

function sanitizeValue(
  value: unknown,
  path: string,
  depth: number,
  options: Required<SanitizeOptions>,
  state: { truncated: boolean; redacted: boolean; truncationPaths: string[] },
  seen: WeakSet<object>
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return truncateString(value, options.maxStringLength, path, state);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "function" || typeof value === "symbol") {
    return `[${typeof value}]`;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    // Encoded errors: keep name/message/code but redact sensitive fields and
    // bound the message length.
    const errorRecord: Record<string, unknown> = {
      name: value.name,
      message: truncateString(value.message, options.maxStringLength, `${path}.message`, state),
    };
    const anyError = value as unknown as Record<string, unknown>;
    for (const key of ["code", "status", "statusCode", "errno", "syscall"]) {
      if (anyError[key] !== undefined) {
        errorRecord[key] = anyError[key];
      }
    }
    if (anyError.cause !== undefined) {
      errorRecord.cause = sanitizeValue(
        anyError.cause,
        `${path}.cause`,
        depth + 1,
        options,
        state,
        seen
      );
    }
    return errorRecord;
  }

  if (typeof value === "object") {
    if (seen.has(value as object)) {
      return "[Circular]";
    }
    if (depth >= options.maxDepth) {
      state.truncated = true;
      state.truncationPaths.push(path);
      return "[TRUNCATED: max depth reached]";
    }
    seen.add(value as object);

    if (Array.isArray(value)) {
      const result: unknown[] = [];
      const limit = Math.min(value.length, options.maxArrayLength);
      for (let i = 0; i < limit; i++) {
        result.push(
          sanitizeValue(value[i], `${path}[${i}]`, depth + 1, options, state, seen)
        );
      }
      if (value.length > limit) {
        state.truncated = true;
        state.truncationPaths.push(path);
        result.push(`[TRUNCATED ${value.length - limit} items]`);
      }
      return result;
    }

    // Handle objects that carry encoded error payloads (e.g. JSON-RPC errors).
    const record = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    const keys = Object.keys(record);
    const limit = Math.min(keys.length, options.maxKeys);
    for (let i = 0; i < limit; i++) {
      const key = keys[i];
      const childPath = path ? `${path}.${key}` : key;
      if (isSensitiveField(key)) {
        state.redacted = true;
        result[key] = REDACTED;
        continue;
      }
      result[key] = sanitizeValue(
        record[key],
        childPath,
        depth + 1,
        options,
        state,
        seen
      );
    }
    if (keys.length > limit) {
      state.truncated = true;
      state.truncationPaths.push(path);
      result.__truncatedKeys = keys.length - limit;
    }
    return result;
  }

  return String(value);
}

/**
 * Sanitize a resolver diagnostic payload: redact sensitive fields, bound
 * nesting/array/string sizes, and mark truncation explicitly.
 */
export function sanitizeResolverPayload<T = unknown>(
  payload: T,
  options: SanitizeOptions = {}
): SanitizeResult<T> {
  const resolved: Required<SanitizeOptions> = {
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxStringLength: options.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH,
    maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
    maxKeys: options.maxKeys ?? DEFAULT_MAX_KEYS,
    maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
  };

  const state = { truncated: false, redacted: false, truncationPaths: [] as string[] };
  const seen = new WeakSet<object>();

  let sanitized = sanitizeValue(payload, "", 0, resolved, state, seen);

  // Enforce an overall byte budget on the serialized payload.
  let serialized: string;
  try {
    serialized = JSON.stringify(sanitized) ?? "";
  } catch {
    serialized = String(sanitized);
  }

  if (byteLength(serialized) > resolved.maxPayloadBytes) {
    state.truncated = true;
    state.truncationPaths.push("$payload");
    const marker = `[TRUNCATED: payload exceeded ${resolved.maxPayloadBytes} bytes]`;
    if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
      sanitized = {
        ...(sanitized as Record<string, unknown>),
        __truncated: marker,
      } as unknown as T;
    } else {
      sanitized = marker as unknown as T;
    }
  }

  if (state.truncated) {
    if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
      sanitized = {
        ...(sanitized as Record<string, unknown>),
        __truncated: true,
        __truncationPaths: state.truncationPaths,
      } as unknown as T;
    }
  }

  return {
    value: sanitized,
    truncated: state.truncated,
    redacted: state.redacted,
    truncationPaths: state.truncationPaths,
  };
}

/**
 * Build a pino serializer that applies resolver sanitization to a log field.
 */
export function createResolverSerializer(options: SanitizeOptions = {}) {
  return (value: unknown): unknown => {
    if (value === null || value === undefined) {
      return value;
    }
    return sanitizeResolverPayload(value, options).value;
  };
}

export function getLogger(level: string = "info"): Logger {
  if (!logger) {
    const sanitize = createResolverSerializer();
    logger = pino({
      level,
      formatters: {
        log(object: Record<string, unknown>) {
          const { value } = sanitizeResolverPayload(object);
          return value as Record<string, unknown>;
        },
      },
      serializers: {
        err: (err: unknown) => sanitize(err),
        error: (err: unknown) => sanitize(err),
        payload: (payload: unknown) => sanitize(payload),
        data: (data: unknown) => sanitize(data),
        response: (response: unknown) => sanitize(response),
      },
      transport: process.env.NODE_ENV === "production"
        ? undefined
        : { target: "pino/file", options: { destination: 1 } }
    });
  }
  return logger;
}
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>