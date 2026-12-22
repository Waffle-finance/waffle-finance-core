/**
 * Focused tests for the strict integer / positive-limit query-param
 * validation in `routes/audit.ts`. Uses stub repo/exporter objects so the
 * test exercises only the route-level parsing behavior.
 */

import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import pino from 'pino';
import { auditRoutes } from '../src/server/routes/audit.js';
import type { AuditRepository } from '../src/audit/audit-repo.js';
import type { AuditExporter } from '../src/audit/audit-exporter.js';

function buildApp() {
  const log = pino({ level: 'silent' });

  const repo = {
    query: vi.fn().mockResolvedValue({ entries: [], nextCursor: null, totalCount: 0 }),
    tail: vi.fn().mockResolvedValue([]),
  } as unknown as AuditRepository;

  const exporter = {
    orderTimeline: vi.fn(),
    validateOrderSequences: vi.fn(),
    exportNdjson: vi.fn(),
  } as unknown as AuditExporter;

  const app = express();
  app.use('/api', auditRoutes(repo, exporter, log));
  return { app, repo };
}

describe('GET /api/audit — limit query-param validation', () => {
  it('rejects a malformed limit like "12junk" with a bad_request response', async () => {
    const { app, repo } = buildApp();

    const res = await request(app).get('/api/audit').query({ limit: '12junk' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_request');
    expect(repo.query).not.toHaveBeenCalled();
  });

  it('accepts a valid limit and passes it through unchanged', async () => {
    const { app, repo } = buildApp();

    const res = await request(app).get('/api/audit').query({ limit: '42' });

    expect(res.status).toBe(200);
    expect(repo.query).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 42 }),
    );
  });

  it('rejects a zero limit', async () => {
    const { app, repo } = buildApp();

    const res = await request(app).get('/api/audit').query({ limit: '0' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_request');
    expect(repo.query).not.toHaveBeenCalled();
  });

  it('rejects a negative limit', async () => {
    const { app, repo } = buildApp();

    const res = await request(app).get('/api/audit').query({ limit: '-1' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_request');
    expect(repo.query).not.toHaveBeenCalled();
  });

  it('uses the default limit when omitted', async () => {
    const { app, repo } = buildApp();

    const res = await request(app).get('/api/audit');

    expect(res.status).toBe(200);
    expect(repo.query).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 100 }),
    );
  });

  it('accepts boundary limits 1 and 1000', async () => {
    const { app, repo } = buildApp();

    await request(app).get('/api/audit').query({ limit: '1' }).expect(200);
    await request(app).get('/api/audit').query({ limit: '1000' }).expect(200);
    expect(repo.query).toHaveBeenNthCalledWith(1, expect.objectContaining({ limit: 1 }));
    expect(repo.query).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1000 }));
  });

  it('rejects over-limit, fractional, and nonnumeric limit values before querying', async () => {
    const { app, repo } = buildApp();

    for (const limit of ['1001', '1.5', 'abc', '']) {
      const res = await request(app).get('/api/audit').query({ limit });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('bad_request');
    }
    expect(repo.query).not.toHaveBeenCalled();
  });

  it('rejects a malformed afterId', async () => {
    const { app } = buildApp();

    const res = await request(app).get('/api/audit').query({ afterId: '5abc' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_request');
  });
});

describe('GET /api/audit/tail — n page-size validation', () => {
  it('uses default 50 when omitted and accepts boundary 1 and 500', async () => {
    const { app, repo } = buildApp();

    await request(app).get('/api/audit/tail').expect(200);
    await request(app).get('/api/audit/tail').query({ n: '1' }).expect(200);
    await request(app).get('/api/audit/tail').query({ n: '500' }).expect(200);
    expect(repo.tail).toHaveBeenNthCalledWith(1, 50);
    expect(repo.tail).toHaveBeenNthCalledWith(2, 1);
    expect(repo.tail).toHaveBeenNthCalledWith(3, 500);
  });

  it.each(['0', '-1', '501', '2.5', 'notanumber'])('rejects invalid n=%s before querying', async (n) => {
    const { app, repo } = buildApp();

    const res = await request(app).get('/api/audit/tail').query({ n });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_request');
    expect(repo.tail).not.toHaveBeenCalled();
  });
});

describe('GET /api/audit/export — pageSize validation', () => {
  const originalKeys = process.env.COORDINATOR_OPERATOR_KEYS;

  function buildExportApp() {
    process.env.COORDINATOR_OPERATOR_KEYS = 'audit-export-key';
    const log = pino({ level: 'silent' });
    const repo = {
      query: vi.fn().mockResolvedValue({ entries: [], nextCursor: null, totalCount: 0 }),
      tail: vi.fn().mockResolvedValue([]),
    } as unknown as AuditRepository;
    const exporter = {
      orderTimeline: vi.fn(),
      validateOrderSequences: vi.fn(),
      exportNdjson: vi.fn().mockResolvedValue({ entriesProcessed: 0, finalCursor: null }),
    } as unknown as AuditExporter;
    const app = express();
    app.use('/api', auditRoutes(repo, exporter, log));
    return { app, exporter };
  }

  it('uses default 500 when omitted and accepts boundary 1 and 1000', async () => {
    try {
      const { app, exporter } = buildExportApp();
      await request(app).get('/api/audit/export').set('Authorization', 'Bearer audit-export-key').expect(200);
      await request(app).get('/api/audit/export').set('Authorization', 'Bearer audit-export-key').query({ pageSize: '1' }).expect(200);
      await request(app).get('/api/audit/export').set('Authorization', 'Bearer audit-export-key').query({ pageSize: '1000' }).expect(200);
      expect(exporter.exportNdjson).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ pageSize: 500 }));
      expect(exporter.exportNdjson).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({ pageSize: 1 }));
      expect(exporter.exportNdjson).toHaveBeenNthCalledWith(3, expect.anything(), expect.objectContaining({ pageSize: 1000 }));
    } finally {
      if (originalKeys === undefined) delete process.env.COORDINATOR_OPERATOR_KEYS;
      else process.env.COORDINATOR_OPERATOR_KEYS = originalKeys;
    }
  });

  it.each(['0', '-5', '1001', '10.5', 'bad'])('rejects invalid pageSize=%s before streaming', async (pageSize) => {
    try {
      const { app, exporter } = buildExportApp();
      const res = await request(app)
        .get('/api/audit/export')
        .set('Authorization', 'Bearer audit-export-key')
        .query({ pageSize });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('bad_request');
      expect(exporter.exportNdjson).not.toHaveBeenCalled();
    } finally {
      if (originalKeys === undefined) delete process.env.COORDINATOR_OPERATOR_KEYS;
      else process.env.COORDINATOR_OPERATOR_KEYS = originalKeys;
    }
  });
});

