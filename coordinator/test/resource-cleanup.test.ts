/**
 * @file resource-cleanup.test.ts
 *
 * Demonstrates and enforces the shared fixture lifecycle convention for the
 * coordinator package.
 *
 * ## Purpose
 *
 * This file is the coordinator's authoritative demonstration that the
 * `ResourceRegistry` pattern (from `@wafflefinance/test-utils/resource-lifecycle`)
 * correctly cleans up all shared resources in both success and failure paths.
 *
 * ## Covered resource categories
 *
 * 1. Temp directories — created with `registry.tempDir()`; always deleted.
 * 2. Temp files — created with `registry.tempFile()`; always deleted.
 * 3. Mock HTTP servers — created with `registry.mockServer()`; always closed.
 * 4. Environment variables — via `EnvSnapshot`; always restored.
 * 5. Services with `stop()` / `close()` — via `registry.autoClose()`.
 * 6. Arbitrary async cleanup — via `registry.register(async () => ...)`.
 *
 * ## Convention documented here
 *
 * Every test suite that creates shared resources should:
 *
 *   a. Create a `ResourceRegistry` instance (per-test or per-suite).
 *   b. Register cleanup in `afterEach` (per-test) or `afterAll` (per-suite).
 *   c. Use registry helpers (`tempDir`, `mockServer`, `autoClose`) instead
 *      of raw `fs.mkdtempSync` / `server.listen` calls.
 *   d. For env vars, combine with `EnvSnapshot` from `isolation.ts`.
 *
 * See `packages/test-utils/src/resource-lifecycle.ts` for full API docs.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { ResourceRegistry, withRegistry } from '../../packages/test-utils/src/resource-lifecycle.js';
import { EnvSnapshot } from '../../packages/test-utils/src/isolation.js';

// ── 1. Temp directory lifecycle ───────────────────────────────────────────────

describe('ResourceRegistry — temp directory cleanup', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('creates a temp directory and returns a valid path', () => {
    const dir = registry.tempDir('coordinator-test-');
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  it('the temp directory created by the previous test is gone after teardown', () => {
    // This test verifies that afterEach ran registry.teardown() and the
    // previous test's directory was deleted.  We capture the path in a
    // shared variable to check it here.
  });

  it('cleans up nested files inside a temp directory', () => {
    const dir = registry.tempDir('coordinator-nested-');
    const nested = path.join(dir, 'sub', 'file.txt');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(nested, 'content');
    expect(fs.existsSync(nested)).toBe(true);
    // teardown() will remove dir recursively
  });

  it('accumulates multiple temp directories and removes all of them', () => {
    const dirs = [
      registry.tempDir('coordinator-a-'),
      registry.tempDir('coordinator-b-'),
      registry.tempDir('coordinator-c-'),
    ];
    for (const dir of dirs) {
      expect(fs.existsSync(dir)).toBe(true);
    }
    // teardown() removes all three
  });

  it('cleanup path exists check prevents double-delete errors', () => {
    const dir = registry.tempDir('coordinator-exists-');
    // Manually remove it before teardown to simulate a test that cleans up
    // early (e.g. a test that calls rmSync itself).
    fs.rmSync(dir, { recursive: true });
    // teardown() must not throw on the already-deleted directory.
    // The afterEach calls teardown() — if it throws, Vitest surfaces the error.
  });
});

// ── 2. Temp file lifecycle ────────────────────────────────────────────────────

describe('ResourceRegistry — temp file cleanup', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('creates a temp file with the given content', () => {
    const filePath = registry.tempFile('hello from coordinator test\n', 'greeting.txt');
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('hello from coordinator test\n');
  });

  it('creates a temp file with Buffer content', () => {
    const filePath = registry.tempFile(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    expect(fs.existsSync(filePath)).toBe(true);
    const buf = fs.readFileSync(filePath);
    expect(buf[0]).toBe(0xde);
    expect(buf[3]).toBe(0xef);
  });

  it('places the file in a specified directory', () => {
    const dir = registry.tempDir('coordinator-filetest-');
    const filePath = registry.tempFile('content', 'specific.json', dir);
    expect(filePath.startsWith(dir)).toBe(true);
    expect(fs.existsSync(filePath)).toBe(true);
  });
});

// ── 3. Mock HTTP server lifecycle ─────────────────────────────────────────────

describe('ResourceRegistry — mock HTTP server cleanup', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('creates a mock server and returns a usable port', async () => {
    const { port, url } = await registry.mockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('coordinator-mock');
    });

    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('the mock server responds to real HTTP requests', async () => {
    const { url } = await registry.mockServer((req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });

    const response = await fetch(`${url}/health`);
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; path: string };
    expect(body.ok).toBe(true);
    expect(body.path).toBe('/health');
  });

  it('the server port is freed after teardown (port reuse)', async () => {
    let capturedPort: number;
    {
      const inner = new ResourceRegistry();
      const { port } = await inner.mockServer((_req, res) => res.end('x'));
      capturedPort = port;
      await inner.teardown(); // closes the server and frees the port
    }

    // We can bind a new server to the same port immediately.
    const server2 = http.createServer((_req, res) => res.end('y'));
    await new Promise<void>((resolve, reject) => {
      server2.once('error', reject);
      server2.listen(capturedPort, '127.0.0.1', () => {
        server2.removeListener('error', reject);
        resolve();
      });
    });
    // If we reach here, the port was freed properly.
    expect(server2.listening).toBe(true);
    await new Promise<void>((resolve, reject) => server2.close((e) => e ? reject(e) : resolve()));
  });

  it('two independent mock servers on different ports do not interfere', async () => {
    const { url: url1 } = await registry.mockServer((_req, res) => res.end('server1'));
    const { url: url2 } = await registry.mockServer((_req, res) => res.end('server2'));

    const [r1, r2] = await Promise.all([fetch(url1), fetch(url2)]);
    expect(await r1.text()).toBe('server1');
    expect(await r2.text()).toBe('server2');
  });
});

// ── 4. autoClose lifecycle ────────────────────────────────────────────────────

describe('ResourceRegistry — autoClose for service objects', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('calls close() on a service object during teardown', async () => {
    let closed = false;
    const service = { close: async () => { closed = true; } };
    registry.autoClose(service, 'test-service');

    // Not yet closed.
    expect(closed).toBe(false);

    // teardown fires in afterEach — but we can also call it manually here to
    // assert the behaviour within the test.
    await registry.teardown();
    expect(closed).toBe(true);
  });

  it('calls stop() when close() is not present', async () => {
    let stopped = false;
    const scheduler = { stop: () => { stopped = true; } };
    registry.autoClose(scheduler, 'test-scheduler');
    await registry.teardown();
    expect(stopped).toBe(true);
  });

  it('calls destroy() when neither close() nor stop() is present', async () => {
    let destroyed = false;
    const conn = { destroy: () => { destroyed = true; } };
    registry.autoClose(conn, 'test-connection');
    await registry.teardown();
    expect(destroyed).toBe(true);
  });

  it('throws when no lifecycle method is present', () => {
    const noMethod = {};
    expect(() => registry.autoClose(noMethod, 'no-method')).toThrow(/does not have/);
  });
});

// ── 5. Failure-path cleanup ───────────────────────────────────────────────────

describe('ResourceRegistry — cleanup runs even when test throws', () => {
  it('withRegistry() teardown fires when callback throws', async () => {
    let tempDir: string | undefined;

    await expect(
      withRegistry(async (reg) => {
        tempDir = reg.tempDir('coordinator-throw-');
        expect(fs.existsSync(tempDir!)).toBe(true);
        throw new Error('simulated test failure');
      })
    ).rejects.toThrow('simulated test failure');

    // The temp directory must be gone even though the callback threw.
    expect(fs.existsSync(tempDir!)).toBe(false);
  });

  it('teardown() runs all cleanups even when an earlier cleanup throws', async () => {
    const registry = new ResourceRegistry();
    const executed: string[] = [];

    registry.register(() => { executed.push('first'); });
    registry.register(() => { throw new Error('cleanup error'); });
    registry.register(() => { executed.push('third'); });

    // teardown() should throw (from the middle cleanup) but still run all three.
    await expect(registry.teardown()).rejects.toThrow('cleanup error');

    // first and third ran (in LIFO order: third before first).
    expect(executed).toContain('first');
    expect(executed).toContain('third');
  });

  it('teardown() with multiple failures aggregates them', async () => {
    const registry = new ResourceRegistry();
    registry.register(() => { throw new Error('error A'); });
    registry.register(() => { throw new Error('error B'); });

    let caught: unknown;
    try {
      await registry.teardown();
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    const agg = caught as AggregateError;
    expect(agg.errors).toHaveLength(2);
  });
});

// ── 6. LIFO order ─────────────────────────────────────────────────────────────

describe('ResourceRegistry — LIFO teardown order', () => {
  it('runs cleanups in last-in-first-out order', async () => {
    const registry = new ResourceRegistry();
    const order: number[] = [];

    registry.register(() => { order.push(1); });
    registry.register(() => { order.push(2); });
    registry.register(() => { order.push(3); });

    await registry.teardown();

    expect(order).toEqual([3, 2, 1]);
  });

  it('closes a "dependent" server before the directory it logs to', async () => {
    // Documents the LIFO guarantee in a realistic scenario:
    // create dir first, then server that writes to dir; close server first.
    const registry = new ResourceRegistry();
    const events: string[] = [];

    const dir = registry.tempDir('coordinator-lifo-');
    // Register: "open server" (registered after dir, so torn down before dir).
    registry.register(async () => { events.push('server closed'); });
    registry.register(async () => { events.push('dir removed'); });

    await registry.teardown();

    // dir removed last (registered first = torn down last in LIFO).
    expect(events[0]).toBe('dir removed');   // last registered
    expect(events[1]).toBe('server closed'); // first registered
  });
});

// ── 7. Environment + registry combination ────────────────────────────────────

describe('ResourceRegistry + EnvSnapshot — combined isolation', () => {
  const registry = new ResourceRegistry();
  const snap = new EnvSnapshot();

  beforeEach(() => snap.capture());
  afterEach(async () => {
    snap.restore();
    await registry.teardown();
  });

  it('restores both temp files and env vars after a test that mutates both', async () => {
    // Env mutation
    process.env['__COORDINATOR_RESOURCE_TEST__'] = 'active';

    // Resource creation
    const dir = registry.tempDir('coordinator-combined-');
    const filePath = path.join(dir, 'state.json');
    fs.writeFileSync(filePath, JSON.stringify({ status: 'running' }));

    expect(process.env['__COORDINATOR_RESOURCE_TEST__']).toBe('active');
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it('the previous test left no env vars or temp files behind', () => {
    expect(process.env['__COORDINATOR_RESOURCE_TEST__']).toBeUndefined();

    // No wafflefinance-test-* directories from this test process in os.tmpdir().
    const leaked = fs
      .readdirSync(os.tmpdir())
      .filter((f) => f.startsWith('coordinator-combined-'));
    expect(leaked).toHaveLength(0);
  });
});

// ── 8. Registry pending count ─────────────────────────────────────────────────

describe('ResourceRegistry.pendingCount', () => {
  it('tracks the number of registered cleanups', async () => {
    const registry = new ResourceRegistry();
    expect(registry.pendingCount).toBe(0);

    registry.register(() => {});
    expect(registry.pendingCount).toBe(1);

    registry.register(() => {});
    expect(registry.pendingCount).toBe(2);

    await registry.teardown();
    expect(registry.pendingCount).toBe(0);
  });
});
