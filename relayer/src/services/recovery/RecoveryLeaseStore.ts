/**
 * @fileoverview Distributed lease (compare-and-set) for recovery work claiming.
 *
 * Problem
 * -------
 * Horizontally scaled relayer instances can discover the same pending
 * recovery candidate (order) at the same time. Each instance keeps its own
 * in-memory request map, so the per-instance duplicate check cannot prevent
 * two workers from both submitting a settlement and spending gas twice.
 *
 * Solution
 * --------
 * `RecoveryLeaseStore` provides an atomic lease around recovery work
 * claiming. A lease is keyed by the *order identity* (`order:<orderHash>`),
 * not by the per-instance request id, so every worker contends on the same
 * key. At most one worker holds a live lease for a key at a time.
 *
 * Semantics
 * ---------
 * - `acquire` is a compare-and-set: it only succeeds when no unexpired lease
 *   is held by a different owner. An expired lease may be taken over, which
 *   is what lets a crashed worker's job become eligible again after a
 *   bounded period.
 * - `renew` (heartbeat) extends `expiresAt` while the owner is still alive
 *   and still holds the lease. Renewal fails once the lease has expired or
 *   been taken over, which the service logs as a warning.
 * - `release` frees the lease early, but only for the recorded owner, so a
 *   stale worker cannot release a lease that has already been taken over.
 *
 * Persistence / CAS
 * -----------------
 * With `storageDir` set, leases live under `<storageDir>/leases/`. The
 * check-and-write is serialized by a per-key mutex directory created with
 * `mkdirSync` (atomic on POSIX and Windows local volumes), and the lease
 * record itself is written tmp-then-rename so readers never see a partial
 * record. This requires the storage directory to be shared between workers
 * (shared volume / same host). A crashed worker can leave a stale mutex
 * directory behind; it is reclaimed once its mtime is older than
 * {@link STALE_MUTEX_MS}. Without `storageDir` the store is in-memory only
 * and still enforces single-owner exclusivity within the process.
 *
 * This lease is the first line of defense; on-chain transaction idempotency
 * remains the second line if a lease is lost mid-submission.
 */

import { randomBytes } from 'crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { getLogger } from '../../logger.js';

const log = getLogger().child({ component: 'recovery-lease-store' });

/**
 * A mutex directory older than this is assumed abandoned (the critical
 * section is a few synchronous fs calls, so anything this old is a crash
 * leftover) and is reclaimed via atomic rename before retrying.
 */
const STALE_MUTEX_MS = 30_000;
/** Default number of mutex acquisition attempts before giving up. */
const DEFAULT_MUTEX_ATTEMPTS = 3;
/** Default delay between mutex acquisition attempts. */
const DEFAULT_MUTEX_RETRY_DELAY_MS = 5;

/** The on-disk / in-memory shape of a held lease. */
export interface RecoveryLease {
  /** Lease key, e.g. `order:<orderHash>`. */
  key: string;
  /** Identity of the worker instance holding the lease. */
  ownerId: string;
  /** Unique per acquisition; distinguishes successive holders. */
  nonce: string;
  acquiredAt: number;
  /** Last successful heartbeat (epoch ms). */
  heartbeatAt: number;
  /** Lease expiry (epoch ms). After this the lease may be taken over. */
  expiresAt: number;
}

export interface RecoveryLeaseStoreOptions {
  /**
   * Root directory for durable leases. Lease records live in a `leases/`
   * subdirectory so they never collide with recovery-job files. Pass `null`
   * for an in-memory-only store (per-process exclusivity).
   */
  storageDir?: string | null;
  /** Injectable clock (epoch ms) for deterministic tests. Defaults to Date.now. */
  now?: () => number;
  /** Mutex acquisition attempts before acquire() gives up. */
  mutexAttempts?: number;
  /** Delay between mutex acquisition attempts (ms). */
  mutexRetryDelayMs?: number;
}

export class RecoveryLeaseStore {
  private readonly storageDir: string | null;
  private readonly leasesDir: string | null;
  private readonly now: () => number;
  private readonly mutexAttempts: number;
  private readonly mutexRetryDelayMs: number;
  /** In-memory mirror used when storageDir is null. */
  private readonly memLeases = new Map<string, RecoveryLease>();

  constructor(opts: RecoveryLeaseStoreOptions = {}) {
    this.storageDir = opts.storageDir === undefined ? null : opts.storageDir;
    this.leasesDir = this.storageDir ? join(this.storageDir, 'leases') : null;
    this.now = opts.now ?? (() => Date.now());
    this.mutexAttempts = opts.mutexAttempts ?? DEFAULT_MUTEX_ATTEMPTS;
    this.mutexRetryDelayMs = opts.mutexRetryDelayMs ?? DEFAULT_MUTEX_RETRY_DELAY_MS;
    if (this.leasesDir && !existsSync(this.leasesDir)) {
      mkdirSync(this.leasesDir, { recursive: true });
    }
  }

  /**
   * Compare-and-set acquire. Returns the new lease, or `null` when an
   * unexpired lease is held by a different owner. Re-acquiring by the same
   * owner acts as a renewal. An expired lease is taken over atomically.
   */
  acquire(key: string, ownerId: string, ttlMs: number): RecoveryLease | null {
    if (!this.leasesDir) {
      const cur = this.memLeases.get(key);
      const now = this.now();
      if (cur && cur.expiresAt > now && cur.ownerId !== ownerId) return null;
      const lease = this._newLease(key, ownerId, now, ttlMs);
      this.memLeases.set(key, lease);
      return lease;
    }

    for (let i = 0; i < this.mutexAttempts; i++) {
      const cur = this._read(key);
      const now = this.now();
      if (cur && cur.expiresAt > now && cur.ownerId !== ownerId) return null;

      if (this._tryLock(key)) {
        try {
          // Re-check inside the critical section: another worker may have
          // acquired between our first read and winning the mutex.
          const inside = this._read(key);
          const t = this.now();
          if (inside && inside.expiresAt > t && inside.ownerId !== ownerId) {
            return null;
          }
          const lease = this._newLease(key, ownerId, t, ttlMs);
          this._write(lease);
          log.debug({ key, ownerId, expiresAt: lease.expiresAt }, '[recovery-lease] acquired');
          return lease;
        } finally {
          this._unlock(key);
        }
      }
      this._sleep(this.mutexRetryDelayMs);
    }
    return null;
  }

  /**
   * Heartbeat: extend the lease expiry. Returns `false` when the lease is
   * gone, expired, or owned by someone else (i.e. it was taken over).
   */
  renew(key: string, ownerId: string, ttlMs: number): boolean {
    if (!this.leasesDir) {
      const cur = this.memLeases.get(key);
      const now = this.now();
      if (!cur || cur.ownerId !== ownerId || cur.expiresAt <= now) return false;
      cur.heartbeatAt = now;
      cur.expiresAt = now + ttlMs;
      return true;
    }

    if (!this._tryLock(key)) return false;
    try {
      const cur = this._read(key);
      const now = this.now();
      if (!cur || cur.ownerId !== ownerId || cur.expiresAt <= now) return false;
      cur.heartbeatAt = now;
      cur.expiresAt = now + ttlMs;
      this._write(cur);
      return true;
    } finally {
      this._unlock(key);
    }
  }

  /**
   * Release the lease. Only the recorded owner can release; a stale worker
   * cannot free a lease that has already been taken over by someone else.
   */
  release(key: string, ownerId: string): void {
    if (!this.leasesDir) {
      const cur = this.memLeases.get(key);
      if (cur && cur.ownerId === ownerId) this.memLeases.delete(key);
      return;
    }
    if (!this._tryLock(key)) return;
    try {
      const cur = this._read(key);
      if (cur && cur.ownerId === ownerId) {
        try {
          rmSync(this._filePath(key), { force: true });
        } catch { /* best-effort */ }
        log.debug({ key, ownerId }, '[recovery-lease] released');
      }
    } finally {
      this._unlock(key);
    }
  }

  /** Return the live (unexpired) lease for `key`, or `null`. */
  get(key: string): RecoveryLease | null {
    const lease = this.leasesDir ? this._read(key) : (this.memLeases.get(key) ?? null);
    if (!lease) return null;
    return lease.expiresAt > this.now() ? lease : null;
  }

  // ── Internal ────────────────────────────────────────────────────────────

  private _newLease(key: string, ownerId: string, now: number, ttlMs: number): RecoveryLease {
    return {
      key,
      ownerId,
      nonce: randomBytes(8).toString('hex'),
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: now + ttlMs,
    };
  }

  private _safeKey(key: string): string {
    return key.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 120);
  }

  private _filePath(key: string): string {
    return join(this.leasesDir!, `${this._safeKey(key)}.json`);
  }

  private _mutexPath(key: string): string {
    return join(this.leasesDir!, `${this._safeKey(key)}.mutex`);
  }

  private _read(key: string): RecoveryLease | null {
    if (!this.leasesDir) return this.memLeases.get(key) ?? null;
    const fpath = this._filePath(key);
    try {
      if (!existsSync(fpath)) return null;
      const parsed = JSON.parse(readFileSync(fpath, 'utf-8')) as RecoveryLease;
      if (
        parsed &&
        typeof parsed.key === 'string' &&
        typeof parsed.ownerId === 'string' &&
        typeof parsed.expiresAt === 'number'
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null; // missing or corrupt — treated as absent
    }
  }

  private _write(lease: RecoveryLease): void {
    if (!this.leasesDir) {
      this.memLeases.set(lease.key, lease);
      return;
    }
    const fpath = this._filePath(lease.key);
    const tmp = `${fpath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(lease), 'utf-8');
      renameSync(tmp, fpath);
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch { /* best-effort */ }
      log.warn(
        { key: lease.key, err: err instanceof Error ? err.message : String(err) },
        '[recovery-lease] persist failed',
      );
    }
  }

  /**
   * Atomically create the per-key mutex directory. Reclaims a stale mutex
   * left behind by a crashed worker by renaming it aside (rename is atomic;
   * only one contender can win) before retrying the create.
   */
  private _tryLock(key: string): boolean {
    const mutex = this._mutexPath(key);
    for (;;) {
      try {
        mkdirSync(mutex);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          log.warn(
            { key, err: err instanceof Error ? err.message : String(err) },
            '[recovery-lease] mutex create failed',
          );
          return false;
        }
        try {
          const st = statSync(mutex);
          if (this.now() - st.mtimeMs <= STALE_MUTEX_MS) return false;
          // Stale: move it aside atomically, then retry the create. If the
          // rename fails another worker already reclaimed it — loop again.
          const tombstone = `${mutex}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
          try {
            renameSync(mutex, tombstone);
            rmSync(tombstone, { recursive: true, force: true });
          } catch { /* lost the reclaim race or already gone */ }
        } catch {
          continue; // mutex vanished between EEXIST and stat — retry create
        }
      }
    }
  }

  private _unlock(key: string): void {
    if (!this.leasesDir) return;
    try {
      rmSync(this._mutexPath(key), { recursive: true, force: true });
    } catch { /* best-effort */ }
  }

  /** Blocking sleep for the mutex retry path (sync API, rare contention). */
  private _sleep(ms: number): void {
    if (ms <= 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
}
