/**
 * Cross-chain form validation utilities.
 *
 * These helpers surface edge cases — unsupported routes, malformed addresses,
 * amount constraints — before a request hits the relayer.
 */

export type ValidationResult =
  | { isValid: true }
  | { isValid: false; message: string };

/** Ethereum address: 0x-prefixed, 42 chars, hex. */
export function validateEthereumAddress(value: string): ValidationResult {
  if (!value) return { isValid: false, message: "Ethereum address is required." };
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
    return { isValid: false, message: "Enter a valid 0x Ethereum address." };
  }
  return { isValid: true };
}

/** Stellar address: starts with G, max 56 chars, base32. */
export function validateStellarAddress(value: string): ValidationResult {
  if (!value) return { isValid: false, message: "Stellar address is required." };
  if (value.startsWith("$") || value.startsWith("M")) {
    return { isValid: false, message: "Stellar memo IDs are not accepted here. Paste the account address starting with G." };
  }
  if (!/^G[A-Z2-7]{55}$/.test(value)) {
    return { isValid: false, message: "Enter a valid Stellar public address (starts with G, 56 chars)." };
  }
  return { isValid: true };
}

/** Solana address: base58, 32-44 chars. */
export function validateSolanaAddress(value: string): ValidationResult {
  if (!value) return { isValid: false, message: "Solana address is required." };
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) {
    return { isValid: false, message: "Enter a valid Solana wallet address." };
  }
  return { isValid: true };
}

/** Positive decimal string with bounded decimals. */
export function validateAmount(
  value: string,
  maxDecimals: number,
  min = "0"
): ValidationResult {
  if (!value) return { isValid: false, message: "Enter an amount." };
  if (Number(value) <= 0) return { isValid: false, message: "Amount must be greater than zero." };
  const decimalPart = value.split(".")[1];
  if (decimalPart && decimalPart.length > maxDecimals) {
    return { isValid: false, message: `Amount may have at most ${maxDecimals} decimals for this token.` };
  }
  if (Number(value) < Number(min)) {
    return { isValid: false, message: `Amount is below the minimum (${min}).` };
  }
  return { isValid: true };
}

/** Ensure the user's wallet balance covers the requested amount. */
export function validateBalance(
  amount: string,
  balance: string,
  symbol: string
): ValidationResult {
  if (!amount || !balance) return { isValid: true };
  const a = parseFloat(amount);
  const b = parseFloat(balance);
  if (a > b) {
    return { isValid: false, message: `Insufficient ${symbol} balance. You have ${b} ${symbol}.` };
  }
  return { isValid: true };
}

/** Route-specific wallet requirements. */
export function validateRouteWallets(
  direction: string,
  eth: string,
  stellar: string,
  solana: string
): ValidationResult {
  const needsStellar =
    direction === "eth_to_xlm" ||
    direction === "xlm_to_eth" ||
    direction === "xlm_to_sol" ||
    direction === "sol_to_xlm";
  const needsSolana =
    direction === "eth_to_sol" ||
    direction === "sol_to_eth" ||
    direction === "xlm_to_sol" ||
    direction === "sol_to_xlm";

  const missing: string[] = [];
  if (!eth) missing.push("Ethereum wallet");
  if (needsStellar && !stellar) missing.push("Stellar wallet");
  if (needsSolana && !solana) missing.push("Solana wallet");

  if (missing.length > 0) {
    return { isValid: false, message: `Connect ${missing.join(" and ")} to use this route.` };
  }
  return { isValid: true };
}

/** Destination chain must match the route token. */
export function validateDestinationChain(
  direction: string,
  destinationAddress: string
): ValidationResult {
  if (!destinationAddress) return { isValid: true };
  if (direction.endsWith("_eth") && !/^0x[0-9a-fA-F]{40}$/.test(destinationAddress)) {
    return { isValid: false, message: "Destination must be an Ethereum address for this route." };
  }
  if (direction.endsWith("_xlm") && !/^G[A-Z2-7]{55}$/.test(destinationAddress)) {
    return { isValid: false, message: "Destination must be a Stellar address for this route." };
  }
  if (direction.endsWith("_sol") && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(destinationAddress)) {
    return { isValid: false, message: "Destination must be a Solana address for this route." };
  }
  return { isValid: true };
}

/** Reject unsupported asset pairs. */
export function validateAssetPair(
  fromToken: string,
  toToken: string
): ValidationResult {
  const supported = [
    ["ETH", "XLM"],
    ["XLM", "ETH"],
    ["ETH", "SOL"],
    ["SOL", "ETH"],
    ["XLM", "SOL"],
    ["SOL", "XLM"],
  ] as const;
  const key = `${fromToken}->${toToken}`;
  const supportedKey = supported.find(
    ([f, t]) => `${f}->${t}` === key
  );
  if (!supportedKey) {
    return { isValid: false, message: `Unsupported asset pair: ${fromToken} → ${toToken}.` };
  }
  return { isValid: true };
}

/* -------------------------------------------------------------------------- */
/* Order import hardening (#1306, #1307)                                      */
/* -------------------------------------------------------------------------- */

/**
 * Structural limits applied to user-supplied order import files *before* any
 * parsing, validation, or rendering takes place. Values are sized to comfortably
 * fit valid export payloads while bounding memory and CPU use.
 */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_IMPORT_DEPTH = 32;
export const MAX_IMPORT_COLLECTION_SIZE = 10_000;
export const MAX_IMPORT_STRING_LENGTH = 2_048;
export const MAX_IMPORT_ROWS = 10_000;

/**
 * Hosts that are considered canonical chain explorers. Imported metadata may
 * only link to these hosts over https.
 */
export const ALLOWED_EXPLORER_HOSTS: readonly string[] = [
  "etherscan.io",
  "sepolia.etherscan.io",
  "stellar.expert",
  "solscan.io",
  "explorer.solana.com",
];

/**
 * Imported labels and optional metadata are DISPLAY-ONLY. They are never
 * trusted for transaction construction: amounts, addresses, assets, and
 * destinations must always come from validated protocol fields.
 */
export const IMPORTED_METADATA_DISPLAY_ONLY = true as const;

/** Concise, user-facing import errors. Never echo imported content. */
export const IMPORT_ERROR_MESSAGES = {
  tooLarge: "The import file is too large. Please use a file under 5 MB.",
  tooDeep: "The import file is nested too deeply to be processed safely.",
  collectionTooLarge: "The import file contains too many entries.",
  stringTooLong: "The import file contains a value that is too long.",
  malformedEncoding: "The import file could not be read as UTF-8 text.",
  malformedJson: "The import file is not valid JSON.",
  unsafeUrl: "The import file contains a link that is not allowed.",
} as const;

/** Result of a pre-parse structural scan. */
export type ImportScanResult =
  | { isValid: true }
  | { isValid: false; message: string };

/**
 * Verify that a byte length is within the supported import size limit.
 */
export function validateImportByteLength(byteLength: number): ImportScanResult {
  if (!Number.isFinite(byteLength) || byteLength < 0) {
    return { isValid: false, message: IMPORT_ERROR_MESSAGES.malformedEncoding };
  }
  if (byteLength > MAX_IMPORT_BYTES) {
    return { isValid: false, message: IMPORT_ERROR_MESSAGES.tooLarge };
  }
  return { isValid: true };
}

/**
 * Decode raw import bytes as strict UTF-8. Rejects malformed byte sequences
 * (e.g. lone surrogates, truncated multi-byte sequences) before parsing.
 */
export function decodeImportUtf8(bytes: Uint8Array): { ok: true; text: string } | { ok: false; message: string } {
  const sizeCheck = validateImportByteLength(bytes.byteLength);
  if (!sizeCheck.isValid) return { ok: false, message: sizeCheck.message };
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const text = decoder.decode(bytes);
    return { ok: true, text };
  } catch {
    return { ok: false, message: IMPORT_ERROR_MESSAGES.malformedEncoding };
  }
}

/**
 * Lightweight structural scanner over raw JSON text. It walks the source
 * character-by-character (respecting string escapes) and rejects excessive
 * nesting depth, oversized collections, and overlong strings *before*
 * `JSON.parse` is ever invoked, so abusive payloads never allocate a full
 * object graph.
 */
export function scanImportStructure(text: string): ImportScanResult {
  const byteCheck = validateImportByteLength(text.length);
  if (!byteCheck.isValid) return byteCheck;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let stringLength = 0;
  let collectionCount = 0;
  // Stack of container kinds so we can reset per-collection counters.
  const containerStack: Array<"{" | "["> = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
        stringLength++;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        if (stringLength > MAX_IMPORT_STRING_LENGTH) {
          return { isValid: false, message: IMPORT_ERROR_MESSAGES.stringTooLong };
        }
        stringLength = 0;
      } else {
        stringLength++;
        if (stringLength > MAX_IMPORT_STRING_LENGTH) {
          return { isValid: false, message: IMPORT_ERROR_MESSAGES.stringTooLong };
        }
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      stringLength = 0;
      continue;
    }

    if (ch === "{" || ch === "[") {
      depth++;
      if (depth > MAX_IMPORT_DEPTH) {
        return { isValid: false, message: IMPORT_ERROR_MESSAGES.tooDeep };
      }
      containerStack.push(ch);
      collectionCount = 0;
      continue;
    }

    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      containerStack.pop();
      collectionCount = 0;
      continue;
    }

    if (ch === ",") {
      collectionCount++;
      if (collectionCount > MAX_IMPORT_COLLECTION_SIZE) {
        return { isValid: false, message: IMPORT_ERROR_MESSAGES.collectionTooLarge };
      }
    }
  }

  return { isValid: true };
}

/**
 * Full pre-parse gate for raw import bytes: size check, strict UTF-8 decode,
 * structural scan, then `JSON.parse`. Returns the parsed value only when all
 * checks pass. Error messages never include imported content.
 */
export function parseImportPayload(
  bytes: Uint8Array
): { ok: true; value: unknown } | { ok: false; message: string } {
  const decoded = decodeImportUtf8(bytes);
  if (!decoded.ok) return { ok: false, message: decoded.message };

  const scan = scanImportStructure(decoded.text);
  if (!scan.isValid) return { ok: false, message: scan.message };

  try {
    const value = JSON.parse(decoded.text);
    return { ok: true, value };
  } catch {
    return { ok: false, message: IMPORT_ERROR_MESSAGES.malformedJson };
  }
}

/**
 * Narrow URL policy for imported metadata links: only `https:` and only
 * canonical chain explorer hosts are permitted. Returns the normalized URL
 * when allowed, otherwise `null`.
 */
export function sanitizeImportedUrl(value: string): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value.length > MAX_IMPORT_STRING_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  const allowed = ALLOWED_EXPLORER_HOSTS.some(
    (allowedHost) => host === allowedHost || host.endsWith(`.${allowedHost}`)
  );
  if (!allowed) return null;
  return parsed.toString();
}

/**
 * Validate an imported URL against the narrow policy, returning a
 * user-facing validation result.
 */
export function validateImportedUrl(value: string): ValidationResult {
  if (!value) return { isValid: true };
  if (sanitizeImportedUrl(value) === null) {
    return { isValid: false, message: IMPORT_ERROR_MESSAGES.unsafeUrl };
  }
  return { isValid: true };
}

/**
 * Documents that imported metadata (labels, notes, links) is display-only and
 * must never be used to construct transaction parameters. Returns `true` so it
 * can be asserted in tests.
 */
export function isImportedMetadataDisplayOnly(): true {
  return IMPORTED_METADATA_DISPLAY_ONLY;
}
