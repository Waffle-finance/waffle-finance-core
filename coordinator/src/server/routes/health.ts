import { Router } from 'express';
import { evaluateDependencyHealth } from '../../degraded-mode.js';
import type { ReconciliationStatus } from '../../reconciliation/reconciler.js';

export interface ReadinessCheck {
  name: string;
  ok: boolean;
  detail?: string;
  latencyMs?: number;
}

export type ReadinessCheckProvider = () => ReadinessCheck[] | Promise<ReadinessCheck[]>;

export interface SorobanStalenessInfo {
  state: "connected" | "degraded" | "stale" | "inactive";
  lastPollAgeSeconds: number;
  lastEventAgeSeconds: number;
  lastProcessedLedger: number;
}

export interface HealthRouteOptions {
  getReconciliationStatus?: () => ReconciliationStatus;
  getReadinessChecks?: ReadinessCheckProvider;
  /**
   * Returns the Soroban listener's current staleness state so the /health
   * endpoint can surface it for monitoring dashboards.  Omit when the
   * Soroban listener is not configured.
   */
  getSorobanStalenessInfo?: () => SorobanStalenessInfo;
}

/** Stable schema version emitted by coordinator health, liveness, and readiness endpoints. */
export const HEALTH_SCHEMA_VERSION = 1;

function servicePayload(startedAt: number) {
  return {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    service: 'wafflefinance-coordinator',
    version: process.env.npm_package_version ?? '0.1.0',
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  };
}

function safeReconciliationPayload(status: ReconciliationStatus | null | undefined) {
  if (!status) return null;
  return {
    lastRunAt: status.lastRunAt,
    lastRunOk: status.lastRunOk,
    eventsReplayed: status.eventsReplayed,
  };
}

function safeSorobanPayload(info: SorobanStalenessInfo | null | undefined) {
  if (!info) return null;
  return {
    state: info.state,
    lastPollAgeSeconds: info.lastPollAgeSeconds,
    lastEventAgeSeconds: info.lastEventAgeSeconds,
    lastProcessedLedger: info.lastProcessedLedger,
  };
}

export function healthRoutes(options: HealthRouteOptions = {}): Router {
  const router = Router();
  const startedAt = Date.now();

  router.get('/health', (_req, res) => {
    const reconciliation = safeReconciliationPayload(options.getReconciliationStatus?.() ?? null);
    const soroban = safeSorobanPayload(options.getSorobanStalenessInfo?.() ?? null);
    const degradedServices: string[] = [];
    if (reconciliation && reconciliation.lastRunOk === false) {
      degradedServices.push('reconciliation');
    }
    if (soroban && (soroban.state === 'degraded' || soroban.state === 'stale')) {
      degradedServices.push('soroban');
    }
    const isDegraded = degradedServices.length > 0;
    res.json({
      status: isDegraded ? 'degraded' : 'ok',
      mode: isDegraded ? 'partially_healthy' : 'healthy',
      degradedServices,
      ...servicePayload(startedAt),
      reconciliation,
      soroban,
    });
  });

  // Liveness: never fails solely because a recoverable external dependency is unavailable.
  router.get('/healthz', (_req, res) => {
    res.json({
      status: 'ok',
      ...servicePayload(startedAt),
    });
  });

  router.get('/readyz', async (_req, res) => {
    try {
      const checks = await (options.getReadinessChecks?.() ?? []);
      const report = evaluateDependencyHealth(checks);
      const startupStarting = checks.some(
        check => check.name === 'startup_phase' && !check.ok,
      );
      const ok = !startupStarting && report.overall === 'healthy';
      const mode = startupStarting ? 'degraded' : report.overall;
      const degradedServices = startupStarting
        ? ['startup_phase', ...report.degradedServices]
        : report.degradedServices;
      res.status(ok ? 200 : 503).json({
        status: ok ? 'ok' : 'degraded',
        mode,
        degradedServices,
        ...servicePayload(startedAt),
        checks,
      });
    } catch {
      res.status(503).json({
        status: 'degraded',
        mode: 'degraded',
        degradedServices: ['readiness'],
        ...servicePayload(startedAt),
        checks: [
          {
            name: 'readiness',
            ok: false,
            detail: 'readiness_check_failed',
          },
        ],
      });
    }
  });

  return router;
}
