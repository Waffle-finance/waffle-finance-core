import { rpcQueueWaitSeconds, rpcQueueDepth, rpcInFlight } from "./metrics.js";

export type RpcCategory = "read" | "write";

export class RpcQueueCancelledError extends Error {
  constructor(chain: string) {
    super(`RPC queue wait cancelled for ${chain}`);
    this.name = "RpcQueueCancelledError";
  }
}

export class RpcQueueExpiredError extends Error {
  constructor(chain: string, category: RpcCategory) {
    super(`RPC queue wait expired for ${chain}/${category}`);
    this.name = "RpcQueueExpiredError";
  }
}

export class RpcQueueFullError extends Error {
  constructor(chain: string, category: RpcCategory) {
    super(`RPC queue is full for ${chain}/${category}`);
    this.name = "RpcQueueFullError";
  }
}

interface QueueEntry {
  priority: boolean;
  start: () => void;
  cancel: (error: Error) => void;
}

interface Pool {
  active: number;
  queue: QueueEntry[];
}

export interface RpcConcurrencyOptions {
  readLimit?: number;
  writeLimit?: number;
  queueLimit?: number;
  queueTimeoutMs?: number;
}

export interface RpcRunOptions {
  signal?: AbortSignal;
  priority?: boolean;
  timeoutMs?: number;
}

function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  return value;
}

export class RpcConcurrencyLimiter {
  private readonly readLimit: number;
  private readonly writeLimit: number;
  private readonly queueLimit: number;
  private readonly queueTimeoutMs: number;
  private readonly pools = new Map<string, Pool>();

  constructor(options: RpcConcurrencyOptions = {}) {
    this.readLimit = positiveInt(options.readLimit ?? 8, "readLimit");
    this.writeLimit = positiveInt(options.writeLimit ?? 2, "writeLimit");
    this.queueLimit = nonNegativeInt(options.queueLimit ?? 64, "queueLimit");
    this.queueTimeoutMs = positiveInt(options.queueTimeoutMs ?? 30_000, "queueTimeoutMs");
  }

  run<T>(
    chain: string,
    category: RpcCategory,
    fn: () => Promise<T>,
    options: RpcRunOptions = {}
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(new RpcQueueCancelledError(chain));
    }

    const pool = this.pool(chain, category);
    const limit = category === "read" ? this.readLimit : this.writeLimit;
    if (pool.active < limit) return this.start(chain, category, pool, fn);

    if (pool.queue.length >= this.queueLimit) {
      return Promise.reject(new RpcQueueFullError(chain, category));
    }

    return new Promise<T>((resolve, reject) => {
      const queuedAt = Date.now();
      const timeoutMs = options.timeoutMs ?? this.queueTimeoutMs;
      positiveInt(timeoutMs, "timeoutMs");
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => entry.cancel(new RpcQueueCancelledError(chain));
      const entry: QueueEntry = {
        priority: options.priority ?? false,
        start: () => {
          cleanup();
          this.remove(pool, entry);
          if (options.signal?.aborted) {
            reject(new RpcQueueCancelledError(chain));
            this.publish(chain, category, pool);
            return;
          }
          rpcQueueWaitSeconds.observe(
            { chain, category },
            (Date.now() - queuedAt) / 1000
          );
          this.start(chain, category, pool, fn).then(resolve, reject);
        },
        cancel: (error) => {
          cleanup();
          this.remove(pool, entry);
          rpcQueueWaitSeconds.observe(
            { chain, category },
            (Date.now() - queuedAt) / 1000
          );
          this.publish(chain, category, pool);
          reject(error);
        },
      };

      timer = setTimeout(
        () => entry.cancel(new RpcQueueExpiredError(chain, category)),
        options.timeoutMs ?? this.queueTimeoutMs
      );
      options.signal?.addEventListener("abort", onAbort, { once: true });

      if (entry.priority) {
        const index = pool.queue.findIndex((queued) => !queued.priority);
        if (index === -1) pool.queue.push(entry);
        else pool.queue.splice(index, 0, entry);
      } else {
        pool.queue.push(entry);
      }
      this.publish(chain, category, pool);
    });
  }

  load(chain: string, category: RpcCategory): { active: number; queued: number } {
    const pool = this.pool(chain, category);
    return { active: pool.active, queued: pool.queue.length };
  }

  private start<T>(
    chain: string,
    category: RpcCategory,
    pool: Pool,
    fn: () => Promise<T>
  ): Promise<T> {
    pool.active++;
    this.publish(chain, category, pool);
    let result: Promise<T>;
    try {
      result = fn();
    } catch (error) {
      result = Promise.reject(error);
    }
    return result.finally(() => {
      pool.active--;
      const next = pool.queue.shift();
      this.publish(chain, category, pool);
      next?.start();
    });
  }

  private pool(chain: string, category: RpcCategory): Pool {
    const key = `${chain}:${category}`;
    let pool = this.pools.get(key);
    if (!pool) {
      pool = { active: 0, queue: [] };
      this.pools.set(key, pool);
    }
    return pool;
  }

  private remove(pool: Pool, entry: QueueEntry): void {
    const index = pool.queue.indexOf(entry);
    if (index !== -1) pool.queue.splice(index, 1);
  }

  private publish(chain: string, category: RpcCategory, pool: Pool): void {
    rpcInFlight.set({ chain, category }, pool.active);
    rpcQueueDepth.set({ chain, category }, pool.queue.length);
  }
}

export function rpcConcurrencyOptionsFromEnv(
  env: NodeJS.ProcessEnv
): RpcConcurrencyOptions {
  const number = (name: string): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw === "") return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new RangeError(`${name} must be a number`);
    return value;
  };
  return {
    readLimit: number("RESOLVER_RPC_READ_CONCURRENT"),
    writeLimit: number("RESOLVER_RPC_WRITE_CONCURRENT"),
    queueLimit: number("RESOLVER_RPC_QUEUE_LIMIT"),
    queueTimeoutMs: number("RESOLVER_RPC_QUEUE_TIMEOUT_MS"),
  };
}

export const resolverRpcLimiter = new RpcConcurrencyLimiter(
  rpcConcurrencyOptionsFromEnv(process.env)
);
