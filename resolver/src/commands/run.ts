import { createServer } from "node:http";
import express from "express";
import {
  SupportPolicyValidationError,
  assertSupportPolicy,
  supportsAction,
} from "@wafflefinance/config";
import { loadConfig } from "../config.js";
import { validateResolverConfig, ConfigValidationError } from "../validation.js";
import { getLogger } from "../logger.js";
import { EthereumListener } from "../listeners/ethereum.js";
import { SorobanListener } from "../listeners/soroban.js";
import { Supervisor, FatalError } from "../supervisor.js";
import {
  DrainCoordinator,
  DrainingError,
  ShutdownOrchestrator,
  createFileAmbiguousTxSink,
  resolveDrainTimeoutMs,
  type OperationMeta,
} from "../shutdown-drain.js";
import { startResolverHealthServer } from "../health.js";
import { buildSupportPolicy, chainLabel, logSupportPolicy } from "../support.js";
import { metricsRouter } from "../routes/metrics.js";
import { ResolverStatusMonitor } from "../registry-status.js";
import { buildKeyRings, KeyRotationError, type ResolverKeyRing } from "../key-rotation.js";
import { ResolverWorkLimiter, workLimiterOptionsFromEnv } from "../work-limiter.js";
import { OrderEligibilityGate } from "../order-eligibility.js";
import { ResolverOrderIntake, type IntakeResult } from "../order-intake.js";
import {
  startTimeSeconds,
  ordersProcessedTotal,
  activeListeners,
  listenerLastEventTimestampSeconds,
} from "../metrics.js";
import {
  resolveResolverMode,
  describeResolverMode,
  createWritePolicy,
  type ResolverMode,
  type WritePolicy,
} from "../write-policy.js";
import {
  startOperationHealthChecks,
  operationHealthOptionsFromEnv,
  type OperationHealthMonitor,
} from "../operation-health.js";

/** Return the first 8 hex chars of a preimage for log correlation — never the full value. */
function preimagePrefix(preimage: string | undefined): string | null {
  if (!preimage) return null;
  const hex = preimage.startsWith("0x") ? preimage.slice(2) : preimage;
  return `0x${hex.slice(0, 8)}…`;
}

// Metric labels, derived from the support policy's canonical chain ids so the
// label strings and the capability checks below cannot drift apart.
const CHAIN_ETH = chainLabel("ethereum");
const CHAIN_SOROBAN = chainLabel("stellar");

/**
 * Maximum time in milliseconds the shutdown sequence is allowed to run before
 * we force-exit.  Prevents a hung listener or in-flight RPC call from
 * blocking the process indefinitely on SIGTERM.
 */
const SHUTDOWN_TIMEOUT_MS = 15_000;

/**
 * How long in-flight operations get to finish once shutdown begins.  Clamped
 * below SHUTDOWN_TIMEOUT_MS so the drain report is always emitted.
 * Override with RESOLVER_SHUTDOWN_DRAIN_MS.
 */
const DRAIN_TIMEOUT_MS = resolveDrainTimeoutMs(
  process.env.RESOLVER_SHUTDOWN_DRAIN_MS,
  SHUTDOWN_TIMEOUT_MS
);

export async function runCommand(): Promise<void> {
  // ── 1. Configuration ──────────────────────────────────────────────────────
  const cfg = loadConfig();
  const log = getLogger(cfg.logLevel);
  log.info({ network: cfg.network }, "WaffleFinance resolver starting");

  startTimeSeconds.set(Math.floor(Date.now() / 1000));

  // ── 2. Startup validation (FATAL on bad credentials / wrong network) ──────
  //
  // Reject bad credentials, wrong chain ids, or mismatched/unreachable RPC
  // endpoints before any listener attaches.  This keeps the resolver from
  // silently missing events or submitting claims against the wrong network.
  try {
    await validateResolverConfig(cfg, { logger: log });
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      log.error({ reason: err.message }, "resolver startup aborted: invalid configuration");
      process.exit(1);
    }
    throw err;
  }
  log.info("resolver configuration validated");

  // ── 2b. Support policy (FATAL when the runtime cannot do any useful work) ──
  //
  // The config validator above proves the credentials and endpoints are
  // *well-formed*.  It does not establish that this deployment can actually
  // observe a chain or settle a route — a resolver with valid keys but no HTLC
  // address would previously start, attach both listeners, and never be able to
  // claim anything.  The support policy makes that capability explicit and
  // refuses to boot a resolver that could not carry a single route.
  const policy = buildSupportPolicy(cfg);
  try {
    assertSupportPolicy(policy);
  } catch (err) {
    if (err instanceof SupportPolicyValidationError) {
      log.error(
        { errors: err.errors },
        "resolver startup aborted: no supported route — check chain configuration"
      );
      process.exit(1);
    }
    throw err;
  }
  logSupportPolicy(policy, log);

  // ── 2b-ii. Operating mode (safe mode / dry run) ──────────────────────────
  //
  // Safe mode (#1299) and dry run (#1302) are deliberate, validated operator
  // controls that disable every resolver-initiated on-chain write.  They are
  // resolved before any signing key is loaded so a read-only process never
  // constructs a write signer at all.
  let mode: ResolverMode;
  let writePolicy: WritePolicy;
  try {
    mode = resolveResolverMode(process.env);
    writePolicy = createWritePolicy(mode, log);
  } catch (err) {
    log.error(
      { reason: err instanceof Error ? err.message : "invalid resolver mode configuration" },
      "resolver startup aborted: invalid operating mode"
    );
    process.exit(1);
  }
  log.info(describeResolverMode(mode), "resolver operating mode");

  // ── 2c. Signing keys, registry eligibility, work limits ──────────────────
  //
  // Key rings (#1091) own which signing key serves which order, so a key can
  // be rotated with an overlap window instead of a service interruption.
  // Only key identifiers are ever logged — never key material.
  //
  // In safe mode / dry run the write signer is never constructed: the key
  // rings are empty and every write path is refused by the policy gate.
  let keyRings: Map<string, ResolverKeyRing>;
  if (writePolicy.writesEnabled) {
    try {
      keyRings = buildKeyRings(
        {
          ethereumPrivateKey: cfg.ethereum.resolverPrivateKey,
          stellarSecret: cfg.soroban.resolverSecret,
        },
        process.env,
        log
      );
    } catch (err) {
      log.error(
        { reason: err instanceof KeyRotationError ? err.message : "invalid signing key configuration" },
        "resolver startup aborted: signing keys could not be loaded"
      );
      process.exit(1);
    }
  } else {
    keyRings = new Map();
    log.warn(
      { mode: mode.kind },
      "write signers not loaded: resolver is running in read-only mode"
    );
  }

  // Registry standing (#1097): new orders require an active, fresh registry
  // status; orders already accepted keep their settlement/refund duties.
  const statusPollRaw = Number(process.env.RESOLVER_STATUS_POLL_INTERVAL_MS);
  const registryMonitor = new ResolverStatusMonitor(cfg, log, {
    intervalMs: Number.isFinite(statusPollRaw) && statusPollRaw > 0 ? statusPollRaw : undefined,
  });
  registryMonitor.start();
  const eligibility = new OrderEligibilityGate({ monitor: registryMonitor, log });

  // Work limiter (#1096): per-order dedup + attempt budget and per-chain
  // concurrency so replayed events cannot cause unbounded RPC/signing calls.
  const limiter = new ResolverWorkLimiter({ log, ...workLimiterOptionsFromEnv(process.env) });
  const intake = new ResolverOrderIntake({
    limiter,
    gate: eligibility,
    keyRings,
    log,
    writePolicy,
  });

  // ── 3. Metrics HTTP server ────────────────────────────────────────────────
  const metricsPort = Number(process.env.RESOLVER_METRICS_PORT ?? 3002);
  const healthPort = Number(process.env.RESOLVER_HEALTH_PORT ?? 3003);

  // Reject equal ports before either server is created.  Binding both to the
  // same port would silently fail — one server would start and the other would
  // either throw an EADDRINUSE late in startup or quietly never accept requests.
  if (metricsPort === healthPort) {
    log.error(
      { metricsPort, healthPort },
      "resolver startup aborted: RESOLVER_METRICS_PORT and RESOLVER_HEALTH_PORT must be different"
    );
    process.exit(1);
  }

  const metricsApp = express();
  metricsApp.use(metricsRouter());
  const metricsServer = createServer(metricsApp);
  metricsServer.listen(metricsPort, () => {
    log.info({ port: metricsPort }, "metrics HTTP server listening");
    activeListeners.set({ chain: "http" }, 1);
  });

  // ── 4. Supervisor and health server ──────────────────────────────────────
  const eth = new EthereumListener(cfg, log);
  const stellar = new SorobanListener(cfg, cfg.pollIntervalMs, log);
  const supervisor = new Supervisor({
    log,
    maxRestarts: 5,
    restartDelayMs: 5_000,
    maxRestartDelayMs: 60_000,
  });

  // Report liveness only for chains the policy says we actually observe.  A
  // hard-coded list reported "stale" for a chain this deployment was never
  // watching, which reads as a fault rather than as a deliberate limitation.
  const observedChains = (["ethereum", "stellar"] as const).filter(
    (chain) => supportsAction(policy, chain, "observe").supported
  );

  // Per-operation health checks (#1298): connectivity alone does not prove
  // the resolver can read orders or submit transactions.  Checks run with
  // explicit timeout budgets and report per-chain operation status; an
  // optional capability failure never marks unrelated chains unavailable.
  const operationHealth: OperationHealthMonitor = startOperationHealthChecks(
    cfg,
    log,
    operationHealthOptionsFromEnv(process.env)
  );

  const healthServer = startResolverHealthServer(
    {
      cfg,
      supervisor,
      policy,
      telemetryChains: observedChains.map(chainLabel),
      keyRings,
      registryMonitor,
      mode,
      writePolicy,
      operationHealth,
    },
    healthPort
  );
  log.info({ port: healthPort, mode: mode.kind }, "resolver health server listening");

  // ── 5. Drain coordination and signal handlers ───────────────────────────
  //
  // Every event handler runs through the DrainCoordinator so shutdown knows
  // what is in flight.  Handlers that broadcast transactions must call
  // `op.recordTx(hash)` right after submission; if shutdown cuts the
  // confirmation wait short, the hash is logged (and journaled to
  // RESOLVER_AMBIGUOUS_TX_LOG when set) for reconciliation on restart.
  //
  // All termination signals funnel through a ShutdownOrchestrator that:
  //   a) stops intake: refuses new operations, signals the supervisor to stop
  //      (cancelling any restart sleep) and stops both listeners,
  //   b) drains in-flight operations for up to DRAIN_TIMEOUT_MS, reporting
  //      any submitted-but-unconfirmed transaction as ambiguous,
  //   c) only then closes HTTP servers / clients,
  //   d) flushes async log transport,
  //   e) force-exits after SHUTDOWN_TIMEOUT_MS to prevent hangs.
  //
  // Repeated signals (e.g. double Ctrl-C) share the first shutdown sequence.

  const ambiguousTxLogPath = process.env.RESOLVER_AMBIGUOUS_TX_LOG;
  const drain = new DrainCoordinator({
    log,
    drainTimeoutMs: DRAIN_TIMEOUT_MS,
    sink: ambiguousTxLogPath ? createFileAmbiguousTxSink(ambiguousTxLogPath) : undefined,
  });

  /**
   * Run an event handler as a tracked operation.  Once draining has begun the
   * handler is skipped (the event will be re-observed from the persisted
   * cursor after restart) instead of starting new work.
   */
  const trackedIntake = (meta: OperationMeta, run: () => Promise<IntakeResult>): void => {
    drain
      .run(meta, run)
      .then((result) => {
        if (result.status !== "processed") {
          log.debug({ ...meta, result }, "event handler not executed");
        }
      })
      .catch((err) => {
        if (err instanceof DrainingError) return;
        log.error({ err, ...meta }, "event handler failed");
      });
  };

  /** Route an order event through the intake layers (limiter → eligibility → key ring). */
  const tracked = (meta: OperationMeta & { orderId: string }, fn: () => void): void => {
    const observerHandler = async () => ({
      validateBeforeSubmit: async () => ({ eligible: true as const }),
      execute: fn,
    });
    const run = (): Promise<IntakeResult> => {
      switch (meta.action) {
        case "order_created":
          return intake.onOrderCreated(meta.chain, meta.orderId, observerHandler);
        case "order_claimed":
          return intake.onSettlement(meta.chain, meta.orderId, "claim", observerHandler);
        case "order_refunded":
          return intake.onSettlement(meta.chain, meta.orderId, "refund", observerHandler);
        default:
          return Promise.resolve(fn()).then(() => ({ status: "processed" as const }));
      }
    };
    trackedIntake(meta, run);
  };

  let shuttingDown = false;
  /** Holds the promise returned by supervisor.run() so shutdown can await it. */
  let supervisorRunPromise: Promise<void> | undefined;

  const orchestrator = new ShutdownOrchestrator(
    drain,
    {
      stopIntake: async () => {
        // Tell the supervisor to stop and cancel any pending restart sleep.
        supervisor.stop();
        registryMonitor.stop();
        operationHealth.stop();

        // Stop listeners concurrently.  Each stop is independently try-caught
        // so one failure doesn't prevent the other from being cleaned up.
        await Promise.allSettled([
          eth.stop().catch((err) => log.warn({ err }, "error stopping Ethereum listener")),
          Promise.resolve().then(() => {
            try {
              stellar.stop();
            } catch (err) {
              log.warn({ err }, "error stopping Soroban listener");
            }
          }),
        ]);

        // Await the supervisor's run loop — it resolves promptly now that it
        // is stopped and the listeners have been told to stop.
        if (supervisorRunPromise) {
          try {
            await supervisorRunPromise;
          } catch {
            // The supervisor may reject if it was in a failed state; ignore
            // here since we're already shutting down intentionally.
          }
        }
      },
      closeClients: async () => {
        activeListeners.set({ chain: "http" }, 0);
        await Promise.allSettled([
          new Promise<void>((resolve) => healthServer.close(() => resolve())),
          new Promise<void>((resolve) => metricsServer.close(() => resolve())),
        ]);
      },
    },
    log
  );

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      // Repeated signal: the orchestrator logs and shares the first sequence.
      void orchestrator.shutdown(signal);
      return;
    }
    shuttingDown = true;

    log.info({ signal, drainTimeoutMs: DRAIN_TIMEOUT_MS }, "resolver shutting down");

    // Arm a hard timeout so we never hang indefinitely.
    const forceExitTimer = setTimeout(() => {
      log.error(
        { timeoutMs: SHUTDOWN_TIMEOUT_MS },
        "shutdown timed out — forcing process exit"
      );
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    // Don't let this timer keep the event loop alive longer than needed.
    forceExitTimer.unref?.();

    const { report } = await orchestrator.shutdown(signal);

    log.info(
      { signal, ambiguous: report.ambiguous.length, timedOut: report.timedOut },
      report.ambiguous.length > 0
        ? "resolver stopped with ambiguous transactions pending reconciliation"
        : "resolver stopped cleanly"
    );

    // Flush pino's async transport so the last log lines land before exit.
    await log.flush?.();

    clearTimeout(forceExitTimer);
    process.exit(0);
  };

  // SIGINT  — Ctrl-C in a terminal / Kubernetes SIGINT during rolling update
  // SIGTERM — standard process termination (systemd, Docker, Kubernetes)
  // SIGHUP  — log rotation / soft reload signal; treated as graceful restart
  //           here (stop + let the process manager restart the binary)
  process.on("SIGINT",  () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGHUP",  () => {
    log.info("SIGHUP received — initiating graceful shutdown for restart");
    void shutdown("SIGHUP");
  });

  // Catch unhandled promise rejections so they surface clearly in logs rather
  // than silently terminating the process with an obscure exit code.
  process.on("unhandledRejection", (reason) => {
    log.error({ reason }, "unhandled promise rejection — this is a bug");
    // Do NOT exit here; the supervisor's error handling will decide what to do.
  });

  // ── 6. Listener set definition ──────────────────────────────────────────
  //
  // The listener set is what the Supervisor restarts on recoverable failure.
  // `start()` attaches to each chain the policy says we can observe; `stop()`
  // tears down whatever was started.  Both operations are awaitable so
  // in-flight work can be drained.
  //
  // Attaching was previously unconditional.  Gating on the policy means a chain
  // the resolver cannot observe is skipped with a logged reason instead of
  // producing a listener that polls an endpoint it can do nothing with.

  const ethObserve = supportsAction(policy, "ethereum", "observe");
  const sorobanObserve = supportsAction(policy, "stellar", "observe");

  if (!ethObserve.supported) {
    log.warn(
      { chain: CHAIN_ETH, code: ethObserve.code },
      `Ethereum listener not started: ${ethObserve.reason}`
    );
  }
  if (!sorobanObserve.supported) {
    log.warn(
      { chain: CHAIN_SOROBAN, code: sorobanObserve.code },
      `Soroban listener not started: ${sorobanObserve.reason}`
    );
  }

  const listeners = {
    async start(): Promise<void> {
      if (ethObserve.supported) {
        await eth.start({
          onOrderCreated: (e) =>
            tracked(
              { chain: CHAIN_ETH, action: "order_created", orderId: e.orderId.toString() },
              () => {
                log.info(
                  { orderId: e.orderId.toString(), hashlock: e.hashlock, amount: e.amount.toString() },
                  "ETH order created"
                );
                ordersProcessedTotal.inc({ chain: CHAIN_ETH, action: "order_created" });
                listenerLastEventTimestampSeconds.set({ chain: CHAIN_ETH }, Math.floor(Date.now() / 1000));
              }
            ),
          onOrderClaimed: (e) =>
            tracked(
              { chain: CHAIN_ETH, action: "order_claimed", orderId: e.orderId.toString() },
              () => {
                log.info({ orderId: e.orderId.toString(), preimagePrefix: preimagePrefix(e.preimage) }, "ETH order claimed");
                ordersProcessedTotal.inc({ chain: CHAIN_ETH, action: "order_claimed" });
                listenerLastEventTimestampSeconds.set({ chain: CHAIN_ETH }, Math.floor(Date.now() / 1000));
              }
            ),
          onOrderRefunded: (e) =>
            tracked(
              { chain: CHAIN_ETH, action: "order_refunded", orderId: e.orderId.toString() },
              () => {
                log.info({ orderId: e.orderId.toString() }, "ETH order refunded");
                ordersProcessedTotal.inc({ chain: CHAIN_ETH, action: "order_refunded" });
                listenerLastEventTimestampSeconds.set({ chain: CHAIN_ETH }, Math.floor(Date.now() / 1000));
              }
            ),
        });
      }

      if (sorobanObserve.supported) {
        await stellar.start({
          onOrderCreated: (e) =>
            tracked(
              { chain: CHAIN_SOROBAN, action: "order_created", orderId: String(e.orderId) },
              () => {
                log.info(
                  { orderId: e.orderId, hashlock: e.hashlock, ledger: e.ledger },
                  "Soroban order created"
                );
                ordersProcessedTotal.inc({ chain: CHAIN_SOROBAN, action: "order_created" });
                listenerLastEventTimestampSeconds.set({ chain: CHAIN_SOROBAN }, Math.floor(Date.now() / 1000));
              }
            ),
          onOrderClaimed: (e) =>
            tracked(
              { chain: CHAIN_SOROBAN, action: "order_claimed", orderId: String(e.orderId) },
              () => {
                log.info(
                  { orderId: e.orderId, preimage: e.preimage, ledger: e.ledger },
                  "Soroban order claimed"
                );
                ordersProcessedTotal.inc({ chain: CHAIN_SOROBAN, action: "order_claimed" });
                listenerLastEventTimestampSeconds.set({ chain: CHAIN_SOROBAN }, Math.floor(Date.now() / 1000));
              }
            ),
          onOrderRefunded: (e) =>
            tracked(
              { chain: CHAIN_SOROBAN, action: "order_refunded", orderId: String(e.orderId) },
              () => {
                log.info({ orderId: e.orderId, ledger: e.ledger }, "Soroban order refunded");
                ordersProcessedTotal.inc({ chain: CHAIN_SOROBAN, action: "order_refunded" });
                listenerLastEventTimestampSeconds.set({ chain: CHAIN_SOROBAN }, Math.floor(Date.now() / 1000));
              }
            ),
          onUnknownEvent: ({ topics, ledger, txHash }) => {
            log.debug(
              { topicCount: topics.length, ledger, txHash },
              "Soroban unknown/non-HTLC event — skipping"
            );
          },
        });
      }
    },

    async stop(): Promise<void> {
      if (ethObserve.supported) await eth.stop();
      if (sorobanObserve.supported) stellar.stop();
    },
  };

  // ── 7. Run ───────────────────────────────────────────────────────────────
  log.info(
    { mode: mode.kind, writesEnabled: writePolicy.writesEnabled },
    mode.kind === "live"
      ? "resolver running; press Ctrl-C to exit"
      : `resolver running in ${mode.kind} mode (no on-chain writes will be submitted); press Ctrl-C to exit`
  );

  supervisorRunPromise = supervisor.run(listeners);

  try {
    await supervisorRunPromise;
    // Supervisor resolved cleanly (stop() was called or listeners exited).
    log.info("supervisor exited cleanly");
  } catch (err) {
    if (shuttingDown) {
      // Error during an intentional shutdown — log at info level and exit 0.
      log.info({ err: err instanceof Error ? err.message : String(err) },
        "supervisor error during shutdown — exiting");
      await log.flush?.();
      process.exit(0);
    }

    if (err instanceof FatalError) {
      log.error({ err }, "fatal listener error — resolver exiting");
    } else {
      log.error(
        { err, restarts: supervisor.restarts },
        "supervisor exhausted restarts — resolver exiting"
      );
    }
    await log.flush?.();
    process.exit(1);
  }
}
