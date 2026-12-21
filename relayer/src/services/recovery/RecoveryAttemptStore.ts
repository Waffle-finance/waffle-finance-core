/**
 * @fileoverview Append-only attempt records for recovery jobs.
 *
 * Problem
 * -------
 * A retry counter alone does not explain *why* a recovery job was attempted
 * or whether it produced a transaction. Operators cannot distinguish a
 * failed estimate from an ambiguous broadcast after the fact.
 *
 * Solution
 * --------
 * `RecoveryAttemptStore` keeps a bounded, append-only history of recovery
 * attempts keyed by recovery job id. Each record captures the outcome
 * category, the transaction reference when known, and timing so a single
 * job's history can be inspected after the fact.
 *
 * Privacy
 * -------
 * Records never contain order snapshots, preimages, or signer material —
 * only identifiers, outcome categories, a tx reference, and timestamps.
 * Any free-text error detail is passed through {@link sanitizeString}
 * (long hex secrets and URL credentials are redacted) and truncated before
 * it is stored.
 *
 * Bounds / retention
 * ------------------
 * History is bounded two ways: at most `maxRecordsPerJob` records per job
 * (oldest dropped first) and records older than `retentionMs` are pruned on
 * every write and read. With `storageDir` set, each job's history is one
 * JSON file under `<storageDir>/attempts/`, written tmp-then-rename.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { getLogger } from '../../logger.js';
import { sanitizeString } from '../../utils/sanitize-for-log.js';

const log = getLogger().child({ component: 'recovery-attempt-store' });

/** Default cap on retained attempt records per recovery job. */
const DEFAULT_MAX_RECORDS_PER_JOB = 20;
/** Default retention window for attempt records. */
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000; // 7 days
/** Max length of any stored free-text error detail. */
const MAX_ERROR_DETAIL_LEN = 300;

/**
 * Outcome category for one attempt. `skipped_lease` records a suppressed
 * attempt (another worker held the recovery lease) so contention is visible
 * in the job's history; it is not a submission.
 */
export type RecoveryAttemptOutcome =
  | 'success'
  | 'transient'
  | 'terminal'
  | 'ambiguous'
  | 'skipped_lease';

/** One append-only attempt record. Contains no secrets by construction. */
export interface RecoveryAttemptRecord {
  /** Recovery job (request) id this attempt belongs to. */
  jobId: string;
  orderId: string;
  orderHash: string;
  /** Submission number for this job (1-based; unchanged for skipped_lease). */
  attempt: number;
  outcome: RecoveryAttemptOutcome;
  chain?: string;
  /** Transaction reference (tx hash / ledger id) when known. */
  txRef?: string;
  errorType?: 'transient' | 'terminal' | 'ambiguous';
  /** Sanitized, truncated error detail — never raw secrets. */
  error?: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

export interface RecoveryAttemptStoreOptions {
  /**
   * Root directory for durable attempt history. Records live in an
   * `attempts/` subdirectory. Pass `null` for in-memory-only (per-process).
   */
  storageDir?: string | null;
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number;
  /** Max retained records per job; oldest are dropped beyond this. */
  maxRecordsPerJob?: number;
  /** Records older than this are pruned on write and read. */
  retentionMs?: number;
}

export class RecoveryAttemptStore {
  private readonly storageDir: string | null;
  private readonly attemptsDir: string | null;
  private readonly now: () => number;
  private readonly maxRecordsPerJob: number;
  private readonly retentionMs: number;
  /** In-memory mirror used when storageDir is null. */
  private readonly mem = new Map<string, RecoveryAttemptRecord[]>();

  constructor(opts: RecoveryAttemptStoreOptions = {}) {
    this.storageDir = opts.storageDir === undefined ? null : opts.storageDir;
    this.attemptsDir = this.storageDir ? join(this.storageDir, 'attempts') : null;
    this.now = opts.now ?? (() => Date.now());
    this.maxRecordsPerJob = opts.maxRecordsPerJob ?? DEFAULT_MAX_RECORDS_PER_JOB;
    this.retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
    if (this.attemptsDir && !existsSync(this.attemptsDir)) {
      mkdirSync(this.attemptsDir, { recursive: true });
    }
  }

  /**
   * Append an attempt record for `record.jobId`. The record is sanitized
   * (error detail redacted + truncated) and the job's history is bounded
   * before persisting.
   */
  record(record: RecoveryAttemptRecord): void {
    const clean: RecoveryAttemptRecord = {
      ...record,
      error: record.error
        ? sanitizeString(record.error).slice(0, MAX_ERROR_DETAIL_LEN)
        : undefined,
    };
    const history = this._load(clean.jobId);
    history.push(clean);
    this._bound(history);
    this._save(clean.jobId, history);
  }

  /** Return the retained attempt history for one job, oldest first. */
  list(jobId: string): RecoveryAttemptRecord[] {
    const history = this._load(jobId);
    this._bound(history);
    if (this.attemptsDir) this._save(jobId, history); // persist pruning
    return history.map((r) => ({ ...r }));
  }

  /** Remove all retained attempt history (in-memory + durable). */
  clear(): void {
    this.mem.clear();
    if (this.attemptsDir && existsSync(this.attemptsDir)) {
      for (const file of readdirSync(this.attemptsDir)) {
        if (file.endsWith('.json')) {
          try { unlinkSync(join(this.attemptsDir, file)); } catch { /* best-effort */ }
        }
      }
    }
  }

  // ── Internal ────────────────────────────────────────────────────────────

  private _safeJobId(jobId: string): string {
    return jobId.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 120);
  }

  private _filePath(jobId: string): string {
    return join(this.attemptsDir!, `${this._safeJobId(jobId)}.json`);
  }

  /** Drop expired records and enforce the per-job cap (oldest first). */
  private _bound(history: RecoveryAttemptRecord[]): void {
    const cutoff = this.now() - this.retentionMs;
    let start = 0;
    while (start < history.length && history[start].finishedAt < cutoff) start++;
    if (start > 0) history.splice(0, start);
    if (history.length > this.maxRecordsPerJob) {
      history.splice(0, history.length - this.maxRecordsPerJob);
    }
  }

  private _load(jobId: string): RecoveryAttemptRecord[] {
    if (!this.attemptsDir) return this.mem.get(jobId) ?? [];
    const fpath = this._filePath(jobId);
    try {
      if (!existsSync(fpath)) return [];
      const parsed = JSON.parse(readFileSync(fpath, 'utf-8')) as RecoveryAttemptRecord[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return []; // missing or corrupt — treated as empty
    }
  }

  private _save(jobId: string, history: RecoveryAttemptRecord[]): void {
    if (!this.attemptsDir) {
      if (history.length === 0) this.mem.delete(jobId);
      else this.mem.set(jobId, history);
      return;
    }
    const fpath = this._filePath(jobId);
    const tmp = `${fpath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(history), 'utf-8');
      renameSync(tmp, fpath);
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch { /* best-effort */ }
      log.warn(
        { jobId, err: err instanceof Error ? err.message : String(err) },
        '[recovery-attempt-store] persist failed',
      );
    }
  }
}
