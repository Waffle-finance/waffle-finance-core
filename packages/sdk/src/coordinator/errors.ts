/**
 * Typed error hierarchy for coordinator client failures.
 *
 * Separating error classes lets callers use `instanceof` guards instead of
 * inspecting raw `error` strings, which is more refactor-safe.
 */

/** Base class for all coordinator client errors. */
export class CoordinatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoordinatorError";
  }
}

/**
 * The coordinator returned a 4xx or 5xx response.
 *
 * `code` is the stable machine-readable `error` field from the response body.
 * `retryable` mirrors the coordinator's hint when present.
 * `operationOutcomeUnknown` identifies a timed-out mutation that may have committed.
 */
export class CoordinatorApiError extends CoordinatorError {
  readonly operationOutcomeUnknown: boolean;

  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryable: boolean = false
  ) {
    super(message);
    this.name = "CoordinatorApiError";
    this.operationOutcomeUnknown = code === "mutation_outcome_unknown";
  }
}

/** The coordinator returned a response that could not be parsed as JSON. */
export class CoordinatorParseError extends CoordinatorError {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "CoordinatorParseError";
  }
}

/** A network-level failure (no response received). */
export class CoordinatorNetworkError extends CoordinatorError {
  constructor(
    message: string,
    public readonly cause?: unknown,
    public readonly operationOutcomeUnknown = false
  ) {
    super(message);
    this.name = "CoordinatorNetworkError";
  }
}

/** The client-side deadline elapsed before a response was received. */
export class CoordinatorTimeoutError extends CoordinatorNetworkError {
  constructor(
    message: string,
    cause: unknown,
    operationOutcomeUnknown: boolean
  ) {
    super(message, cause, operationOutcomeUnknown);
    this.name = "CoordinatorTimeoutError";
  }
}

/** The request was locally invalid and was never sent to the coordinator. */
export class CoordinatorValidationError extends CoordinatorError {
  constructor(
    message: string,
    public readonly field: string,
    public readonly details: string[] = []
  ) {
    super(message);
    this.name = "CoordinatorValidationError";
  }
}

/**
 * An asset or route referenced by a transaction flow is not supported.
 *
 * Raised by strict asset resolution so unsupported tokens can never silently
 * fall back to a native asset during quote or order validation.
 */
export class UnsupportedAssetError extends CoordinatorValidationError {
  public readonly code = "UNSUPPORTED_ASSET" as const;

  constructor(
    message: string,
    public readonly asset?: string,
    public readonly route?: string,
    public readonly chainId?: number,
    details: string[] = []
  ) {
    super(message, "asset", details);
    this.name = "UnsupportedAssetError";
  }
}
