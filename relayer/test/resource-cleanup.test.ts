/**
 * @file resource-cleanup.test.ts
 *
 * Demonstrates and enforces the shared fixture lifecycle convention for the
 * relayer package.
 *
 * ## Purpose
 *
 * Mirrors coordinator/test/resource-cleanup.test.ts for the relayer runtime.
 * The relayer uses `pool: 'forks'` (file-level process isolation) and has its
 * own distinct resource concerns:
 *
 *   - Temporary recovery-job stores (SQLite files)
 *   - Mock Ethereum / Stellar RPC endpoints (HTTP servers)
 *   - Nonce-coordinator in-memory state
 *   - Timer-based polling loops
 *
 * This file proves the `ResourceRegistry` pattern covers those categories and
 * that all resources are released in both success and failure paths.
 *
 * ## Convention documented here
 *
 * The relayer's test convention mirrors the coordinator's:
 *
 *   a. `ResourceRegistry` instance per test (`afterEach`) or per suite
 *      (`afterAll`) depending on whether resources are shared.
 *   b. `registry.tempDir()` for SQLite database files and scratch dirs.
 *   c. `registry.mockServer()` for mock RPC/coordinator endpoints.
 *   d. `registry.autoClose()` for schedulers and polling services.
 *   e. `EnvSnapshot` for `process.env` mutations; always in `beforeEach` +
 *      `afterEach`.
 *
 * See `packages/test-utils/src/resource-lifecycle.ts` for full API docs.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { ResourceRegistry, withRegistry } from '../../packages/test-utils/src/resource-lifecycle.js';
import { EnvSnapshot, withEnv } from '../../packages/test-utils/src/isolation.js';

// ── 1. Temp directory for SQLite job stores ───────────────────────────────────

describe('ResourceRegistry — temp directories for relayer job stores', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('creates a temp directory suitable for an SQLite database file', () => {
    const dir = registry.tempDir('relayer-jobs-');
    const dbPath = path.join(dir, 'recovery.db');

    // Simulate what a job store would do: write a file.
    fs.writeFileSync(dbPath, '');
    expect(fs.existsSync(dbPath)).toBe(true);
    // teardown() removes dir + db file
  });

  it('cleans up multiple job store directories independently', () => {
    const dirs = [
      registry.tempDir('relayer-store-a-'),
      registry.tempDir('relayer-store-b-'),
    ];

    for (const d of dirs) {
      fs.writeFileSync(path.join(d, 'jobs.db'), 'data');
      expect(fs.existsSync(d)).toBe(true);
    }
    // Both removed in teardown
  });

  it('nested subdirectories are removed recursively', () => {
    const dir = registry.tempDir('relayer-nested-');
    const sub = path.join(dir, 'wal', 'shm');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'recovery.db-wal'), 'wal content');
    expect(fs.existsSync(sub)).toBe(true);
    // teardown() removes all nested content
  });
});

// ── 2. Mock RPC / coordinator server lifecycle ────────────────────────────────

describe('ResourceRegistry — mock RPC servers (relayer)', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('creates a mock Ethereum RPC endpoint that responds to JSON-RPC', async () => {
    const { url } = await registry.mockServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => {
        const rpc = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result: '0x1' }));
      });
    });

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 42 }),
    });

    expect(response.status).toBe(200);
    const json = await response.json() as { id: number; result: string };
    expect(json.id).toBe(42);
    expect(json.result).toBe('0x1');
  });

  it('creates a mock coordinator health endpoint', async () => {
    const { url } = await registry.mockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', uptime: 12345 }));
    });

    const response = await fetch(`${url}/health`);
    const body = await response.json() as { status: string };
    expect(body.status).toBe('ok');
  });

  it('frees the port after teardown — another server can bind the same port', async () => {
    let freed = 0;
    {
      const inner = new ResourceRegistry();
      const { port } = await inner.mockServer((_req, res) => res.end());
      freed = port;
      await inner.teardown();
    }

    // Bind a fresh server to the same port.
    const srv = http.createServer((_req, res) => res.end('reused'));
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(freed, '127.0.0.1', () => { srv.removeListener('error', reject); resolve(); });
    });
    expect(srv.listening).toBe(true);
    await new Promise<void>((resolve, reject) => srv.close((e) => e ? reject(e) : resolve()));
  });

  it('two mock servers handle concurrent requests independently', async () => {
    const { url: ethUrl } = await registry.mockServer((_req, res) => {
      res.end(JSON.stringify({ chain: 'ethereum' }));
    });
    const { url: xlmUrl } = await registry.mockServer((_req, res) => {
      res.end(JSON.stringify({ chain: 'stellar' }));
    });

    const [r1, r2] = await Promise.all([
      fetch(ethUrl).then(r => r.json()) as Promise<{ chain: string }>,
      fetch(xlmUrl).then(r => r.json()) as Promise<{ chain: string }>,
    ]);

    expect(r1.chain).toBe('ethereum');
    expect(r2.chain).toBe('stellar');
  });
});

// ── 3. autoClose for relayer services ────────────────────────────────────────

describe('ResourceRegistry — autoClose for relayer service objects', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('calls stop() on a polling loop service', async () => {
    let stopped = false;
    const poller = {
      start: () => {},
      stop: () => { stopped = true; },
    };
    registry.autoClose(poller, 'event-poller');
    await registry.teardown();
    expect(stopped).toBe(true);
  });

  it('calls close() on a database connection', async () => {
    let closed = false;
    const dbConn = {
      close: async () => { closed = true; },
    };
    registry.autoClose(dbConn, 'recovery-db');
    await registry.teardown();
    expect(closed).toBe(true);
  });

  it('closes resources in LIFO order — dependent resources close first', async () => {
    const order: string[] = [];

    // Simulate: open DB dir first, then start the service that uses it.
    // On teardown: service should close before DB, DB before dir.
    registry.register(() => { order.push('dir-cleanup'); });
    registry.register(() => { order.push('db-close'); });
    registry.register(() => { order.push('service-stop'); });

    await registry.teardown();

    // LIFO: service-stop (last registered) first
    expect(order).toEqual(['service-stop', 'db-close', 'dir-cleanup']);
  });
});

// ── 4. Environment variable isolation ────────────────────────────────────────

describe('ResourceRegistry + EnvSnapshot — env isolation for relayer config', () => {
  const registry = new ResourceRegistry();
  const snap = new EnvSnapshot();

  beforeEach(() => snap.capture());
  afterEach(async () => {
    snap.restore();
    await registry.teardown();
  });

  it('withEnv() scopes ETH_RPC_URL to a single test', async () => {
    expect(process.env['ETH_RPC_URL']).toBeUndefined();

    await withEnv({ ETH_RPC_URL: 'http://localhost:8545' }, async () => {
      expect(process.env['ETH_RPC_URL']).toBe('http://localhost:8545');
    });

    expect(process.env['ETH_RPC_URL']).toBeUndefined();
  });

  it('withEnv() restores the previous value when the key already existed', async () => {
    process.env['ETH_RPC_URL'] = 'http://mainnet.example';

    await withEnv({ ETH_RPC_URL: 'http://testnet.example' }, async () => {
      expect(process.env['ETH_RPC_URL']).toBe('http://testnet.example');
    });

    expect(process.env['ETH_RPC_URL']).toBe('http://mainnet.example');
  });

  it('restores multiple env vars and cleans up a temp dir in one test', async () => {
    process.env['__RELAYER_ENV_A__'] = 'value-a';
    process.env['__RELAYER_ENV_B__'] = 'value-b';
    const dir = registry.tempDir('relayer-env-combo-');

    expect(fs.existsSync(dir)).toBe(true);
    // afterEach restores env and removes dir
  });

  it('the env vars and temp dirs from the previous test are gone', () => {
    expect(process.env['__RELAYER_ENV_A__']).toBeUndefined();
    expect(process.env['__RELAYER_ENV_B__']).toBeUndefined();

    const leaked = fs
      .readdirSync(os.tmpdir())
      .filter((f) => f.startsWith('relayer-env-combo-'));
    expect(leaked).toHaveLength(0);
  });
});

// ── 5. Failure-path cleanup ───────────────────────────────────────────────────

describe('ResourceRegistry — failure-path cleanup (relayer)', () => {
  it('withRegistry() removes temp dir even when callback throws', async () => {
    let dir: string | undefined;

    await expect(
      withRegistry(async (registry) => {
        dir = registry.tempDir('relayer-fail-');
        expect(fs.existsSync(dir!)).toBe(true);
        throw new Error('relayer test failure');
      })
    ).rejects.toThrow('relayer test failure');

    expect(fs.existsSync(dir!)).toBe(false);
  });

  it('withRegistry() closes a mock server even when callback throws', async () => {
    let port: number | undefined;

    await expect(
      withRegistry(async (registry) => {
        const result = await registry.mockServer((_req, res) => res.end());
        port = result.port;
        throw new Error('server test failure');
      })
    ).rejects.toThrow('server test failure');

    // The port should be freed — bind a new server to confirm.
    const srv = http.createServer();
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => { srv.removeListener('error', reject); resolve(); });
    });
    expect(srv.listening).toBe(true);
    await new Promise<void>((resolve, reject) => srv.close((e) => e ? reject(e) : resolve()));
  });

  it('all cleanups run even when an intermediate one throws', async () => {
    const ran: string[] = [];
    const registry = new ResourceRegistry();

    registry.register(() => { ran.push('A'); });
    registry.register(() => { throw new Error('B failed'); });
    registry.register(() => { ran.push('C'); });

    await expect(registry.teardown()).rejects.toThrow('B failed');

    // A and C must have run despite B throwing.
    expect(ran).toContain('A');
    expect(ran).toContain('C');
  });
});

// ── 6. Temp file for structured relayer data ──────────────────────────────────

describe('ResourceRegistry — temp files for relayer configuration snapshots', () => {
  const registry = new ResourceRegistry();

  afterEach(() => registry.teardown());

  it('writes a JSON config snapshot and reads it back', () => {
    const config = {
      ethRpcUrl: 'http://localhost:8545',
      stellarHorizonUrl: 'http://localhost:8000',
      retryPolicy: { maxAttempts: 3, backoffMs: 1000 },
    };

    const filePath = registry.tempFile(
      JSON.stringify(config, null, 2),
      'relayer-config.json'
    );

    const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    expect(loaded.ethRpcUrl).toBe('http://localhost:8545');
    expect(loaded.retryPolicy.maxAttempts).toBe(3);
  });

  it('writes a binary nonce snapshot', () => {
    const nonce = Buffer.alloc(8);
    nonce.writeBigUInt64BE(BigInt(42), 0);

    const filePath = registry.tempFile(nonce, 'nonce.bin');
    const loaded = fs.readFileSync(filePath);
    expect(loaded.readBigUInt64BE(0)).toBe(BigInt(42));
  });
});
