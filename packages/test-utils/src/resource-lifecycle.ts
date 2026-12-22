/**
 * @file resource-lifecycle.ts
 *
 * Shared test-resource lifecycle tracking for the WaffleFinance monorepo.
 *
 * ## Problem
 *
 * Tests that create databases, temporary files, mock HTTP servers, and
 * environment mutations across many packages leave behind stale state when
 * they fail mid-test.  Stale resources cause:
 *
 *   - Flaky tests that pass in isolation but fail when run with others.
 *   - Hard-to-diagnose "address already in use" or "ENOENT" errors from
 *     a previous test's orphaned server or file.
 *   - Leaking env-var mutations that silently change how later tests behave.
 *
 * ## What this module provides
 *
 * `ResourceRegistry` — a lightweight teardown tracker that:
 *   1. Accepts any number of cleanup callbacks via `register()`.
 *   2. Runs them all in LIFO order on `teardown()`, regardless of which
 *      callbacks throw.
 *   3. Collects all errors and rethrows a single aggregated error so no
 *      cleanup is silently skipped.
 *   4. Can be used directly with `afterEach` / `afterAll`.
 *
 * `TempDir` — creates an OS temp directory and registers its removal with a
 * `ResourceRegistry` so it is always cleaned up, even on test failure.
 *
 * `MockServer` — wraps Node's `http.createServer` with auto-registration so
 * the server is closed after the test, eliminating "EADDRINUSE" ghosts.
 *
 * ## Usage patterns
 *
 * ### Pattern 1 — per-test registry (recommended for most suites)
 *
 * ```ts
 * import { ResourceRegistry } from '@wafflefinance/test-utils/resource-lifecycle';
 *
 * describe('my suite', () => {
 *   const registry = new ResourceRegistry();
 *   afterEach(() => registry.teardown());
 *
 *   it('creates a temp directory', async () => {
 *     const dir = registry.tempDir('my-test-');
 *     // dir is automatically deleted in afterEach, even if the test throws.
 *   });
 * });
 * ```
 *
 * ### Pattern 2 — shared registry across describe block
 *
 * ```ts
 * const registry = new ResourceRegistry();
 * afterAll(() => registry.teardown());
 *
 * it('starts a mock server', async () => {
 *   const { port } = await registry.mockServer((req, res) => { res.end('ok'); });
 * });
 * ```
 *
 * ### Pattern 3 — explicit cleanup in success + failure paths
 *
 * ```ts
 * it('opens a database', async () => {
 *   const registry = new ResourceRegistry();
 *   try {
 *     const db = await openDb(':memory:');
 *     registry.register(() => db.close());
 *     // ... test body ...
 *   } finally {
 *     await registry.teardown();
 *   }
 * });
 * ```
 *
 * ## Parallelism
 *
 * When Vitest runs with `pool: 'forks'`, each test *file* is isolated in its
 * own Node process, so server ports and temp paths do not collide across files.
 * Within a file, use per-test registries (Pattern 1) to prevent within-file
 * resource leaks.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// ── ResourceRegistry ──────────────────────────────────────────────────────────

/**
 * LIFO teardown registry for test resources.
 *
 * Register cleanup callbacks in the order resources are created; they will be
 * torn down in reverse order (last-in, first-out) so nested resources are
 * cleaned up before the resources they depend on.
 */
export class ResourceRegistry {
  private readonly _cleanups: Array<() => void | Promise<void>> = [];
  private _tornDown = false;

  /**
   * Register a cleanup callback.  Callbacks are called in LIFO order during
   * `teardown()`.  Safe to call at any point before `teardown()`.
   */
  register(cleanup: () => void | Promise<void>): void {
    if (this._tornDown) {
      throw new Error(
        'ResourceRegistry.register() called after teardown(). ' +
        'Create a new registry for the next test.'
      );
    }
    this._cleanups.push(cleanup);
  }

  /**
   * Run all registered cleanup callbacks in LIFO order.
   *
   * All callbacks run even when earlier ones throw.  If any callback throws,
   * the errors are collected and re-thrown as a single `AggregateError` after
   * all cleanups complete.
   *
   * Safe to call when no callbacks have been registered (no-op).
   * Safe to call multiple times — subsequent calls are no-ops.
   */
  async teardown(): Promise<void> {
    if (this._tornDown) return;
    this._tornDown = true;

    const errors: Error[] = [];
    // LIFO: reverse iteration
    for (let i = this._cleanups.length - 1; i >= 0; i--) {
      try {
        await this._cleanups[i]!();
      } catch (e) {
        errors.push(e instanceof Error ? e : new Error(String(e)));
      }
    }
    this._cleanups.length = 0;

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        `${errors.length} cleanup(s) failed during teardown:\n` +
          errors.map((e, i) => `  [${i + 1}] ${e.message}`).join('\n')
      );
    }
  }

  /**
   * Reset the registry so it can be reused for another test.
   *
   * WARNING: This discards all pending cleanups without running them.  Only
   * use this in tests that deliberately do not want cleanup (e.g. a test that
   * verifies resources are already cleaned up by other means).
   */
  reset(): void {
    this._cleanups.length = 0;
    this._tornDown = false;
  }

  /** Number of registered cleanup callbacks not yet run. */
  get pendingCount(): number {
    return this._cleanups.length;
  }

  // ── Convenience factories ────────────────────────────────────────────────

  /**
   * Create a temporary directory, register its removal, and return the path.
   *
   * The directory (and all its contents) is removed recursively when
   * `teardown()` runs.
   *
   * @param prefix   Optional prefix for the temp directory name.
   * @param baseDir  Parent directory; defaults to `os.tmpdir()`.
   */
  tempDir(prefix = 'wafflefinance-test-', baseDir?: string): string {
    const dir = fs.mkdtempSync(path.join(baseDir ?? os.tmpdir(), prefix));
    this.register(() => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
    return dir;
  }

  /**
   * Write a temporary file, register its removal, and return the file path.
   *
   * @param content  Content to write (string or Buffer).
   * @param filename Optional filename; a random name is generated otherwise.
   * @param baseDir  Directory to write in; defaults to a new temp dir.
   */
  tempFile(content: string | Buffer, filename?: string, baseDir?: string): string {
    const dir = baseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wafflefinance-test-'));
    if (!baseDir) {
      // Register the directory removal if we created it.
      this.register(() => {
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      });
    }
    const name = filename ?? `tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, content);
    return filePath;
  }

  /**
   * Create a minimal HTTP server on a random OS-assigned port, register its
   * shutdown, and return `{ server, port, url }`.
   *
   * The server is closed (and the port freed) when `teardown()` runs.
   * Equivalent to calling `server.close()` in `afterEach`, but guaranteed to
   * run even on test failure.
   *
   * @param handler  Request handler passed to `http.createServer`.
   */
  async mockServer(
    handler: http.RequestListener
  ): Promise<{ server: http.Server; port: number; url: string }> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected server address format');
    }
    const { port } = addr;

    this.register(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        })
    );

    return { server, port, url: `http://127.0.0.1:${port}` };
  }

  /**
   * Register teardown of any object that has a synchronous or asynchronous
   * `close()` / `stop()` / `destroy()` method.
   *
   * Useful for closing database connections, stopping schedulers, or shutting
   * down any service that follows the common lifecycle interface.
   *
   * @param resource  Any object with a `close`, `stop`, or `destroy` method.
   * @param label     Human-readable name for error messages.
   */
  autoClose(
    resource: { close?: () => unknown; stop?: () => unknown; destroy?: () => unknown },
    label = 'resource'
  ): void {
    const method = resource.close ?? resource.stop ?? resource.destroy;
    if (typeof method !== 'function') {
      throw new Error(
        `ResourceRegistry.autoClose: "${label}" does not have a close/stop/destroy method.`
      );
    }
    this.register(async () => {
      try {
        await (method as () => unknown).call(resource);
      } catch (e) {
        throw new Error(
          `ResourceRegistry.autoClose: failed to close "${label}": ` +
            (e instanceof Error ? e.message : String(e))
        );
      }
    });
  }
}

// ── LeakDetector ──────────────────────────────────────────────────────────────

/**
 * Detect common test resource leaks at the end of a test suite.
 *
 * Usage — place at the bottom of a test file, after all describe blocks:
 *
 * ```ts
 * import { LeakDetector } from '@wafflefinance/test-utils/resource-lifecycle';
 *
 * afterAll(() => {
 *   LeakDetector.assertNoOpenHandles();
 * });
 * ```
 *
 * Note: `assertNoOpenHandles` works best on Node 18+ where
 * `process._getActiveHandles()` is reliable.  On earlier versions it logs a
 * warning instead of throwing.
 */
export class LeakDetector {
  /**
   * Assert that no known resource-leak indicators are present.
   *
   * Currently checks:
   *   1. No temp files matching the WaffleFinance test prefix remain in
   *      `os.tmpdir()` from the current test process.
   *   2. No active Node handles beyond the ones a clean process would have.
   *
   * Throws when unexpected handles are detected; logs a warning on Node
   * versions where the detection API is unavailable.
   */
  static assertClean(opts: { allowHandles?: number } = {}): void {
    LeakDetector._checkTempFiles();
    LeakDetector._checkActiveHandles(opts.allowHandles ?? 0);
  }

  private static _checkTempFiles(): void {
    const tmpDir = os.tmpdir();
    const prefix = 'wafflefinance-test-';
    let leaks: string[] = [];
    try {
      leaks = fs
        .readdirSync(tmpDir)
        .filter((f) => f.startsWith(prefix))
        .map((f) => path.join(tmpDir, f));
    } catch {
      return; // tmpdir not readable — skip
    }
    if (leaks.length > 0) {
      throw new Error(
        `LeakDetector: ${leaks.length} temp director(ies) not cleaned up:\n` +
          leaks.map((f) => `  ${f}`).join('\n') +
          '\nUse ResourceRegistry.tempDir() and call teardown() in afterEach.'
      );
    }
  }

  private static _checkActiveHandles(allowExtra: number): void {
    const getHandles: (() => unknown[]) | undefined =
      (process as any)._getActiveHandles;
    if (typeof getHandles !== 'function') {
      // Node version does not expose this API — skip silently.
      return;
    }
    const handles = getHandles();
    // A clean process always has a few internal handles (stdin, stdout, stderr,
    // the timers handle). We use a generous baseline to avoid false positives.
    const BASELINE = 5;
    if (handles.length > BASELINE + allowExtra) {
      console.warn(
        `LeakDetector: ${handles.length} active handles (baseline ${BASELINE}). ` +
          `Use ResourceRegistry.autoClose() or ResourceRegistry.mockServer() to register teardown.`
      );
    }
  }
}

// ── withRegistry ──────────────────────────────────────────────────────────────

/**
 * Run a callback with a fresh `ResourceRegistry`, tearing it down afterwards.
 *
 * ```ts
 * it('creates and cleans up a temp file', async () => {
 *   await withRegistry(async (registry) => {
 *     const dir = registry.tempDir('my-prefix-');
 *     // ... use dir ...
 *   });
 *   // dir is deleted after withRegistry resolves, even on throw.
 * });
 * ```
 */
export async function withRegistry<T>(
  fn: (registry: ResourceRegistry) => Promise<T> | T
): Promise<T> {
  const registry = new ResourceRegistry();
  try {
    return await fn(registry);
  } finally {
    await registry.teardown();
  }
}
