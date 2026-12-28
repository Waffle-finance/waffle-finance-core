import type { Request, Response, NextFunction } from "express";
import type { Server } from "node:http";

export interface RequestTimeoutBudgets {
  readTimeoutMs: number;
  mutationTimeoutMs: number;
}

export const DEFAULT_REQUEST_TIMEOUTS: RequestTimeoutBudgets = {
  readTimeoutMs: 8_000,
  mutationTimeoutMs: 15_000,
};

const MAX_REQUEST_TIMEOUTS: RequestTimeoutBudgets = {
  readTimeoutMs: 15_000,
  mutationTimeoutMs: 20_000,
};

export const HTTP_SERVER_TIMEOUTS = {
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  socketIdleTimeoutMs: 60_000,
  shutdownGraceMs: 25_000,
} as const;

export const REQUEST_ABORT_SIGNAL = "requestAbortSignal";

function parseTimeout(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  maximum: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new RangeError(`${key} must be an integer between 1 and ${maximum}`);
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(`${key} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

export function loadRequestTimeouts(env: NodeJS.ProcessEnv = process.env): RequestTimeoutBudgets {
  return {
    readTimeoutMs: parseTimeout(
      env,
      "COORDINATOR_READ_TIMEOUT_MS",
      DEFAULT_REQUEST_TIMEOUTS.readTimeoutMs,
      MAX_REQUEST_TIMEOUTS.readTimeoutMs,
    ),
    mutationTimeoutMs: parseTimeout(
      env,
      "COORDINATOR_MUTATION_TIMEOUT_MS",
      DEFAULT_REQUEST_TIMEOUTS.mutationTimeoutMs,
      MAX_REQUEST_TIMEOUTS.mutationTimeoutMs,
    ),
  };
}

export function configureHttpServerTimeouts(
  server: Server,
  onSocketTimeout: () => void,
): void {
  server.headersTimeout = HTTP_SERVER_TIMEOUTS.headersTimeoutMs;
  server.requestTimeout = HTTP_SERVER_TIMEOUTS.requestTimeoutMs;
  server.keepAliveTimeout = HTTP_SERVER_TIMEOUTS.keepAliveTimeoutMs;
  server.setTimeout(HTTP_SERVER_TIMEOUTS.socketIdleTimeoutMs, (socket) => {
    onSocketTimeout();
    socket.destroy();
  });
}

export function closeHttpServer(
  server: Server,
  graceMs: number,
  onForcedClose: () => void = () => {},
): Promise<void> {
  if (!Number.isFinite(graceMs) || graceMs <= 0) {
    throw new RangeError("HTTP shutdown grace period must be a finite positive number");
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onForcedClose();
      server.closeAllConnections();
    }, graceMs);
    timer.unref();

    server.close((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

function isLongLivedRoute(req: Request): boolean {
  return req.path.endsWith("/events") || req.path.startsWith("/api/audit/export");
}

export function requestTimeoutMiddleware(
  budgets: RequestTimeoutBudgets = loadRequestTimeouts(),
) {
  if (
    !Number.isFinite(budgets.readTimeoutMs) ||
    budgets.readTimeoutMs <= 0 ||
    budgets.readTimeoutMs > MAX_REQUEST_TIMEOUTS.readTimeoutMs ||
    !Number.isFinite(budgets.mutationTimeoutMs) ||
    budgets.mutationTimeoutMs <= 0 ||
    budgets.mutationTimeoutMs > MAX_REQUEST_TIMEOUTS.mutationTimeoutMs
  ) {
    throw new RangeError(
      `Request timeout budgets must be between 1 and ${MAX_REQUEST_TIMEOUTS.readTimeoutMs}ms for reads and between 1 and ${MAX_REQUEST_TIMEOUTS.mutationTimeoutMs}ms for mutations`,
    );
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "OPTIONS" || isLongLivedRoute(req)) {
      next();
      return;
    }

    const isMutation = req.method !== "GET" && req.method !== "HEAD";
    const timeoutMs = isMutation ? budgets.mutationTimeoutMs : budgets.readTimeoutMs;
    const controller = new AbortController();
    res.locals[REQUEST_ABORT_SIGNAL] = controller.signal;

    const timer = setTimeout(() => {
      controller.abort();
      if (res.headersSent) {
        res.destroy();
        return;
      }

      res.set("Connection", "close");
      if (isMutation) {
        res.status(504).json({
          error: "mutation_outcome_unknown",
          message:
            "The request exceeded its deadline. The mutation may still have committed; read the resource state before retrying.",
          retryable: false,
          outcome: "unknown",
        });
        return;
      }

      res.status(504).json({
        error: "request_timeout",
        message: "The request exceeded its deadline.",
        retryable: true,
      });
    }, timeoutMs);
    const abortAndClear = () => {
      if (!res.writableEnded) controller.abort();
      clearTimeout(timer);
    };

    req.once("aborted", abortAndClear);
    res.once("close", abortAndClear);
    res.once("finish", () => clearTimeout(timer));
    next();
  };
}
