import { loadResolverConfig } from "@wafflefinance/config/node";
import {
  ZodError,
  validateResolverConfig,
  type ResolverConfig,
  type NetworkMode,
} from "@wafflefinance/config";
import { ConfigValidationError } from "./validation.js";

export type { ResolverConfig };
export type Network = NetworkMode;

export interface EthereumConfig {
  rpcUrl: string;
  chainId: number;
  htlcEscrow: `0x${string}` | null;
  resolverRegistry: `0x${string}` | null;
  resolverPrivateKey: `0x${string}` | null;
}

/**
 * Resolver operation mode. Both flags default to `false` (normal write mode).
 *
 * - `safeMode`: disables every resolver-initiated on-chain write (settlement
 *   submissions, refunds, claims). Reads and listeners keep running so the
 *   process can still report observed order state.
 * - `dryRun`: exercises candidate selection and policy decisions but never
 *   signs or broadcasts a transaction. May be combined with `safeMode`.
 */
export interface ResolverOperationMode {
  safeMode: boolean;
  dryRun: boolean;
}

export const DEFAULT_OPERATION_MODE: ResolverOperationMode = {
  safeMode: false,
  dryRun: false,
};

function parseBooleanFlag(name: string, raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new ConfigValidationError(
    `${name} must be 'true' or 'false', got: ${raw}`,
  );
}

/**
 * Reads the operation mode from the environment. Kept separate from
 * `loadResolverConfig` so the flags can be validated even when the rest of the
 * resolver configuration is loaded from a file.
 */
export function loadOperationMode(
  env: NodeJS.ProcessEnv = process.env,
): ResolverOperationMode {
  return {
    safeMode: parseBooleanFlag("RESOLVER_SAFE_MODE", env.RESOLVER_SAFE_MODE),
    dryRun: parseBooleanFlag("RESOLVER_DRY_RUN", env.RESOLVER_DRY_RUN),
  };
}

export interface ResolvedOperationMode extends ResolverOperationMode {
  /** Human-readable label used in logs and health responses. */
  label: "write" | "safe" | "dry-run" | "safe+dry-run";
  /** True when no on-chain write may be performed. */
  readOnly: boolean;
  /** True when write credentials are present but will not be used. */
  writeCredentialsPresent: boolean;
}

function modeLabel(mode: ResolverOperationMode): ResolvedOperationMode["label"] {
  if (mode.safeMode && mode.dryRun) return "safe+dry-run";
  if (mode.safeMode) return "safe";
  if (mode.dryRun) return "dry-run";
  return "write";
}

/**
 * Cross-field validation for the operation mode. `safeMode` and `dryRun` may
 * coexist; `dryRun` with write credentials present is allowed but must be
 * reported explicitly so operators know the credentials are being ignored.
 */
export function resolveOperationMode(
  mode: ResolverOperationMode,
  config: Pick<ResolverConfig, "ethereum" | "soroban">,
): ResolvedOperationMode {
  const writeCredentialsPresent = Boolean(
    config.ethereum?.resolverPrivateKey || config.soroban?.resolverSecret,
  );

  if (mode.safeMode && writeCredentialsPresent) {
    // Allowed: the credentials are simply never used. Surfaced via
    // `writeCredentialsPresent` so callers can log the fact.
  }

  return {
    ...mode,
    label: modeLabel(mode),
    readOnly: mode.safeMode || mode.dryRun,
    writeCredentialsPresent,
  };
}

export interface SorobanConfig {
  rpcUrl: string;
  networkPassphrase: string;
  horizonUrl: string;
  htlc: string | null;
  resolverRegistry: string | null;
  resolverSecret: string | null;
}

export interface LoadedResolverConfig extends ResolverConfig {
  operationMode: ResolvedOperationMode;
}

export function loadConfig(): LoadedResolverConfig {
  let config: ResolverConfig;
  try {
    config = loadResolverConfig();
  } catch (err) {
    if (err instanceof ZodError) {
      const issue = err.issues[0];
      const path = issue?.path.join(".");

      if (path === "network") {
        throw new ConfigValidationError(
          `NETWORK_MODE must be 'testnet' or 'mainnet', got: ${process.env.NETWORK_MODE}`,
        );
      }

      const fieldMsg = path ? `Field '${path}' ` : "";
      throw new ConfigValidationError(`${fieldMsg}${issue?.message}`);
    }
    throw err;
  }

  // Cross-field validation runs before any listener binds a port. Failures are
  // reported as a structured list of field names with actionable, redacted
  // reasons so secret values never leak into logs or error surfaces.
  const result = validateResolverConfig(config);
  if (!result.ok) {
    const details = result.errors
      .map((e) => `${e.field}: ${e.reason}`)
      .join("; ");
    throw new ConfigValidationError(
      `Invalid resolver configuration: ${details}`,
      result.errors,
    );
  }

  const operationMode = resolveOperationMode(loadOperationMode(), config);

  return { ...config, operationMode };
}