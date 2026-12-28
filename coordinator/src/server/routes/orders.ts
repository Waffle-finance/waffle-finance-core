import { Router } from "express";
import { z } from "zod";
import type { Logger } from "pino";
import type { OrderRow } from "../../persistence/orders-repo.js";
import type { OrderService } from "../../services/order-service.js";
import { OrderValidationError } from "../../services/order-service.js";
import { announceSchema } from "../../validation/announce.js";
import { historyAddressSchema, orderIdSchema } from "../../validation/address.js";
import {
  makeRateLimiter,
  loadApiKeys,
  loadTrustedProxies,
  resolveClientIp,
  extractBearerToken,
} from "../middleware/ratelimit.js";
import { requireRole, loadOperatorKeys } from "../middleware/auth.js";
import { originValidationMiddleware, loadAllowedOrigins, loadOriginStrictMode } from "../middleware/origin-validation.js";
import { LIMITS } from "../middleware/payload-limits.js";
import type { AbuseDetector } from "../middleware/abuse-detection.js";
import { validationError, orderValidationError, conflictError, notFoundError, invalidCursorError } from "../errors.js";
import { getRequestId, setOrderId } from "../../request-context.js";
import { InvalidCursorError } from "../../persistence/pagination-cursor.js";
import {
  PAGINATION_POLICY,
  parsePageSize,
  parseStrictNonNegativeInt,
} from "../../validation/pagination.js";

function isOrderRefundable(order: OrderRow): boolean {
  return (
    order.status === "expired" ||
    order.status === "src_locked" ||
    order.status === "dst_locked" ||
    (order.status === "failed" && order.srcLockTx !== null)
  );
}

function serialiseOrder(order: OrderRow | null, requestId?: string | null) {
  if (!order) return null;
  // `isRefundable` reflects whether the user can still call refund on-chain:
  //   - expired:    timelock elapsed, on-chain refund not yet confirmed
  //   - src_locked: src funds locked but resolver hasn't filled yet
  //   - dst_locked: both sides locked, can be unwound if secret not revealed
  //   - failed:     terminal, but src funds may still be locked on-chain if
  //                 the failure was detected before the lock expired — flag
  //                 so UIs can surface a refund option when srcLockTx is set.
  return {
    id: order.publicId,
    direction: order.direction,
    status: order.status,
    isRefundable: isOrderRefundable(order),
    hashlock: order.hashlock,
    src: {
      chain: order.srcChain,
      address: order.srcAddress,
      asset: order.srcAsset,
      amount: order.srcAmount,
      safetyDeposit: order.srcSafetyDeposit,
      orderId: order.srcOrderId,
      lockTx: order.srcLockTx,
      lockBlock: order.srcLockBlock,
      timelock: order.srcTimelock
    },
    dst: {
      chain: order.dstChain,
      address: order.dstAddress,
      asset: order.dstAsset,
      amount: order.dstAmount,
      orderId: order.dstOrderId,
      lockTx: order.dstLockTx,
      lockBlock: order.dstLockBlock,
      timelock: order.dstTimelock
    },
    secret: {
      revealed: order.preimage !== null,
      preimage: order.preimage,
      revealedTx: order.secretRevealedTx
    },
    resolver: order.resolverAddress,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    // Operational metadata — correlates this response to server-side logs.
    meta: {
      requestId: requestId ?? null,
      serverTime: Math.floor(Date.now() / 1000),
    },
  };
}

function serialiseRecoveryContext(order: OrderRow) {
  return {
    id: order.publicId,
    direction: order.direction,
    status: order.status,
    isRefundable: isOrderRefundable(order),
    hashlock: order.hashlock,
    src: {
      chain: order.srcChain,
      address: order.srcAddress,
      asset: order.srcAsset,
      amount: order.srcAmount,
      safetyDeposit: order.srcSafetyDeposit,
      orderId: order.srcOrderId,
      lockTx: order.srcLockTx,
      lockBlock: order.srcLockBlock,
      timelock: order.srcTimelock,
    },
    dst: {
      chain: order.dstChain,
      address: order.dstAddress,
      asset: order.dstAsset,
      amount: order.dstAmount,
      orderId: order.dstOrderId,
      lockTx: order.dstLockTx,
      lockBlock: order.dstLockBlock,
      timelock: order.dstTimelock,
    },
    secret: {
      revealed: order.preimage !== null,
      revealedTx: order.secretRevealedTx,
    },
    resolver: order.resolverAddress,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

function stableOrderSnapshot(order: OrderRow): unknown {
  const serialized = serialiseOrder(order, null)!;
  const { meta: _meta, secret, ...publicOrder } = serialized;
  return {
    ...publicOrder,
    secret: {
      revealed: secret.revealed,
      revealedTx: secret.revealedTx,
    },
  };
}

function orderEtag(snapshot: unknown): string {
  const digest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  return `W/"${digest}"`;
}

export function ordersRoutes(orders: OrderService, log?: Logger, abuseDetector?: AbuseDetector): Router {
  const router = Router();

  router.param("id", (_req, res, next, id) => {
    if (typeof id === "string" && id) {
      setOrderId(id);
      res.locals["orderId"] = id;
    }
    next();
  });

  const apiKeys = loadApiKeys();
  const trustedProxies = loadTrustedProxies();
  const operatorKeys = loadOperatorKeys();
  const allowedOrigins = loadAllowedOrigins();
  const originStrict = loadOriginStrictMode();

  // Origin validation for browser-facing mutation route /orders/announce.
  // Service-token routes (src-locked, dst-locked) require bearer auth and are
  // not subject to origin checks — origin validation is independent of auth.
  const announceOriginValidation = originValidationMiddleware({
    allowedOrigins,
    strictMode: originStrict,
    log,
  });

  // 20 announces per IP per minute — rate is intentionally conservative so
  // that legitimate resolvers are not impacted during normal operations.
  const announceRateLimit = makeRateLimiter({
    windowMs: 60_000,
    max: 20,
    name: "orders/announce",
    log,
    apiKeys,
    trustedProxies,
    abuseDetector
  });

  // 240 status reads per IP per minute.  Status polling (history + detail)
  // is the most frequently hit surface of the coordinator, so it gets its own
  // dedicated bucket rather than sharing the announce or secret budgets.
  // Resolvers presenting a valid API key bypass this limit entirely.
  const statusQueryRateLimit = makeRateLimiter({
    windowMs: 60_000,
    max: 240,
    name: "orders/status",
    log,
    apiKeys,
    trustedProxies,
    abuseDetector
  });

  router.post(
    "/orders/announce",
    announceOriginValidation,
    LIMITS.announce,
    announceRateLimit,
    async (req, res, next) => {
      try {
        const parsed = announceSchema.parse(req.body);
        const order = await orders.announce(parsed);
        setOrderId(order.publicId);
        res.locals["orderId"] = order.publicId;
        res.status(201).json(serialiseOrder(order, getRequestId()));
      } catch (err) {
        // Malformed/policy-denied announces count towards abuse detection;
        // transient service failures fall through to the error handler and are
        // deliberately not counted. Trusted API-key clients are exempt.
        if (abuseDetector && (err instanceof z.ZodError || err instanceof OrderValidationError)) {
          const token = extractBearerToken(req);
          abuseDetector.recordInvalidAnnounce({
            clientId: resolveClientIp(req, trustedProxies),
            reason: err instanceof z.ZodError ? "malformed" : "policy_denied",
            timestamp: Date.now(),
            trusted: token !== null && apiKeys.has(token),
          });
        }
        if (err instanceof z.ZodError) {
          res.status(400).json(validationError(err.errors));
          return;
        }
        if (err instanceof OrderValidationError) {
          res.status(400).json(orderValidationError(err.message));
          return;
        }
        next(err);
      }
    }
  );

  // NOTE: the literal /orders/history route must be registered before the
  // /orders/:id param route, otherwise Express matches "history" as an :id.
  router.get("/orders/history", statusQueryRateLimit, async (req, res, next) => {
    const parsedAddress = historyAddressSchema.safeParse(req.query.address);
    if (!parsedAddress.success) {
      res.status(400).json(validationError(parsedAddress.error.errors));
      return;
    }
    const address = parsedAddress.data;

    const limitResult = parsePageSize(req.query.limit, PAGINATION_POLICY.ordersHistory);
    if (!limitResult.ok) {
      res.status(400).json(validationError([], limitResult.message));
      return;
    }
    const limit = limitResult.value;

    // Support both cursor-based (preferred) and offset-based (legacy) pagination
    const cursorParam = req.query.cursor as string | undefined;
    const cursor = cursorParam && cursorParam.trim() !== '' ? cursorParam : undefined;
    if (cursor !== undefined) {
      const cursorNum = Number(cursor);
      if (Number.isFinite(cursorNum) && cursorNum < 0) {
        res.status(400).json(invalidCursorError());
        return;
      }
    }
    const offsetResult = parseStrictNonNegativeInt(req.query.offset, "offset");
    if (!offsetResult.ok) {
      res.status(400).json(validationError([], offsetResult.message));
      return;
    }
    const offset = offsetResult.value;

    try {
      // Use cursor pagination if cursor is provided, otherwise use offset (legacy default)
      if (cursor !== undefined) {
        // Cursor-based pagination
        const result = await orders.historyWithCursor(address, limit, cursor);
        const payload = {
          orders: result.orders.map((o) => serialiseOrder(o, getRequestId())).filter(Boolean),
          pagination: {
            limit,
            count: result.orders.length,
            nextCursor: result.nextCursor
          }
        };
        res.set("Cache-Control", "private, no-cache");
        res.set("ETag", orderEtag({
          orders: result.orders.map(stableOrderSnapshot),
          pagination: payload.pagination,
        }));
        if (req.fresh) {
          res.status(304).end();
          return;
        }
        res.json(payload);
      } else {
        // Offset-based pagination (default for backward compatibility)
        const finalOffset = offset ?? 0;
        const list = await orders.history(address, limit, finalOffset);
        const mapped = list.map((o) => serialiseOrder(o, getRequestId())).filter(Boolean);
        const payload = {
          orders: mapped,
          transactions: mapped,
          pagination: { limit, offset: finalOffset, count: list.length }
        };
        res.set("Cache-Control", "private, no-cache");
        res.set("ETag", orderEtag({
          orders: list.map(stableOrderSnapshot),
          pagination: payload.pagination,
        }));
        if (req.fresh) {
          res.status(304).end();
          return;
        }
        res.json(payload);
      }
    } catch (err) {
      // Handle invalid or context-mismatched cursor gracefully
      if (err instanceof InvalidCursorError) {
        if (err.reason === "context_mismatch") {
          res.status(400).json(
            invalidCursorError("Cursor does not match the current query filters or ordering"),
          );
        } else if (err.reason === "unsupported_version") {
          res.status(400).json(
            invalidCursorError("Cursor format version is no longer supported; restart pagination without a cursor"),
          );
        } else {
          res.status(400).json(invalidCursorError());
        }
        return;
      }
      if (err instanceof Error && err.message.includes('Invalid cursor')) {
        res.status(400).json(invalidCursorError());
        return;
      }
      next(err);
    }
  });

  router.get("/orders/:id", statusQueryRateLimit, async (req, res, next) => {
    const idResult = orderIdSchema.safeParse(req.params.id);
    if (!idResult.success) {
      res.status(400).json(validationError(idResult.error.errors));
      return;
    }
    const id = idResult.data;
    try {
      const order = await orders.get(id);
      if (!order) {
        res.status(404).json(notFoundError("Order not found"));
        return;
      }
      const etag = orderEtag(stableOrderSnapshot(order));
      res.set("Cache-Control", "private, no-cache");
      res.set("ETag", etag);
      if (req.fresh) {
        res.status(304).end();
        return;
      }
      res.json(serialiseOrder(order, getRequestId()));
    } catch (err) {
      next(err);
    }
  });

  router.get("/orders/:id/recovery-context", statusQueryRateLimit, async (req, res, next) => {
    const idResult = orderIdSchema.safeParse(req.params.id);
    if (!idResult.success) {
      res.status(400).json(validationError(idResult.error.errors));
      return;
    }

    try {
      const order = await orders.get(idResult.data);
      if (!order) {
        res.status(404).json(notFoundError("Order not found"));
        return;
      }

      const context = serialiseRecoveryContext(order);
      res.set("Cache-Control", "private, no-cache");
      res.set("ETag", orderEtag(context));
      if (req.fresh) {
        res.status(304).end();
        return;
      }
      res.json(context);
    } catch (err) {
      next(err);
    }
  });

  /**
   * Field-length limits for lock payloads.
   *
   * orderId follows the on-chain order-ID format; 200 chars is generous.
   * txHash is 0x + 64 hex = 66 chars for Ethereum; allow 132 for other chains.
   * blockNumber / timelock are coerced numbers — no string-length bound needed.
   * resolver is an optional address: 100 chars matches the announce address cap.
   */
  const lockSchema = z.object({
    orderId: z.string().min(1).max(200, "orderId must be at most 200 characters"),
    txHash: z.string().min(1).max(132, "txHash must be at most 132 characters"),
    blockNumber: z.coerce.number().int().nonnegative(),
    timelock: z.coerce.number().int().nonnegative(),
  });

  router.post(
    "/orders/:id/src-locked",
    LIMITS.srcLocked,
    requireRole("operator", { operatorKeys, log, trustedProxies }),
    async (req, res, next) => {
      const idResult = orderIdSchema.safeParse(req.params.id);
      if (!idResult.success) {
        res.status(400).json(validationError(idResult.error.errors));
        return;
      }
      try {
        const body = lockSchema.parse(req.body);
        await orders.recordSrcLock({ publicId: idResult.data, actor: "operator_http", ...body });
        res.json({ ok: true });
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json(validationError(err.errors));
          return;
        }
        if (err instanceof OrderValidationError) {
          // Concurrent write conflicts (two listeners racing on the same lock)
          // are semantically different from bad input — return 409 so clients
          // can distinguish and retry with a fresh order fetch (#745).
          if (err.message.startsWith("conflicting")) {
            res.status(409).json(conflictError(err.message));
            return;
          }
          res.status(400).json(orderValidationError(err.message));
          return;
        }
        next(err);
      }
    }
  );

  router.post(
    "/orders/:id/dst-locked",
    LIMITS.dstLocked,
    requireRole("operator", { operatorKeys, log, trustedProxies }),
    async (req, res, next) => {
      const idResult = orderIdSchema.safeParse(req.params.id);
      if (!idResult.success) {
        res.status(400).json(validationError(idResult.error.errors));
        return;
      }
      try {
        const body = lockSchema.extend({ resolver: z.string().nullable().optional() }).parse(req.body);
        await orders.recordDstLock({
          publicId: idResult.data,
          actor: "operator_http",
          orderId: body.orderId,
          txHash: body.txHash,
          blockNumber: body.blockNumber,
          timelock: body.timelock,
          resolver: body.resolver ?? null
        });
        res.json({ ok: true });
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json(validationError(err.errors));
          return;
        }
        if (err instanceof OrderValidationError) {
          if (err.message.startsWith("conflicting")) {
            res.status(409).json(conflictError(err.message));
            return;
          }
          res.status(400).json(orderValidationError(err.message));
          return;
        }
        next(err);
      }
    }
  );

  return router;
}