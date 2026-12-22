import { Router } from "express";
import { z } from "zod";
import type { Logger } from "pino";
import type { SecretService } from "../../services/secret-service.js";
import { SecretRevealError } from "../../services/secret-errors.js";
import { makeRateLimiter, loadApiKeys, loadTrustedProxies } from "../middleware/ratelimit.js";
import { originValidationMiddleware, loadAllowedOrigins, loadOriginStrictMode } from "../middleware/origin-validation.js";
import type { AbuseDetector } from "../middleware/abuse-detection.js";
import { validationError, notRevealedError } from "../errors.js";
import { setOrderId } from "../../request-context.js";

export function secretsRoutes(secrets: SecretService, log?: Logger, abuseDetector?: AbuseDetector): Router {
  const router = Router();

  const apiKeys = loadApiKeys();
  const trustedProxies = loadTrustedProxies();
  const allowedOrigins = loadAllowedOrigins();
  const originStrict = loadOriginStrictMode();

  // Origin validation for browser-facing mutation route /secrets/reveal.
  const revealOriginValidation = originValidationMiddleware({
    allowedOrigins,
    strictMode: originStrict,
    log,
  });

  // Secret reveal is high-value: stricter window (5 reveals per IP per minute).
  // Resolvers presenting a valid API key bypass this limit entirely.
  const revealRateLimit = makeRateLimiter({
    windowMs: 60_000,
    max: 5,
    name: "secrets/reveal",
    log,
    apiKeys,
    trustedProxies,
    abuseDetector
  });

  // Secret GET endpoint: 30 reads per IP per minute (lenient — it's a public read).
  const getSecretRateLimit = makeRateLimiter({
    windowMs: 60_000,
    max: 30,
    name: "secrets/get",
    log,
    apiKeys,
    trustedProxies,
    abuseDetector
  });

  /**
   * Field-length limits for the reveal payload.
   *
   * publicId follows the wf_0x{64 hex} format = 70 chars; allow 100.
   * preimage is 0x + up to 64 hex chars = 132 chars max.
   * txHash is 0x + 64 hex chars = 66 chars; allow 132 for other chains.
   */
  const revealSchema = z.object({
    publicId: z.string().min(1).max(100, "publicId must be at most 100 characters"),
    preimage: z.string()
      .max(132, "preimage must be at most 132 characters")
      .regex(/^0x[0-9a-fA-F]+$/, "preimage must be 0x-prefixed hex"),
    txHash: z.string().min(1).max(132, "txHash must be at most 132 characters"),
  });

  router.post("/secrets/reveal", revealOriginValidation, revealRateLimit, async (req, res, next) => {
  router.post("/secrets/reveal", LIMITS.secretReveal, revealRateLimit, async (req, res, next) => {
    try {
      const body = revealSchema.parse(req.body);
      setOrderId(body.publicId);
      res.locals["orderId"] = body.publicId;
      await secrets.reveal(body.publicId, body.preimage, body.txHash);
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json(validationError(err.errors));
        return;
      }
      // Classified reveal failures map to distinct status codes and stable
      // `error` codes so clients can decide whether to retry or abandon.
      // The error messages are pre-sanitized in SecretService and never
      // contain secret material.
      if (err instanceof SecretRevealError) {
        res.status(err.httpStatus).json({
          error: err.code,
          message: err.message,
          retryable: err.retryable
        });
        return;
      }
      next(err);
    }
  });

  router.get("/secrets/:publicId", getSecretRateLimit, async (req, res, next) => {
    try {
      const publicId = req.params["publicId"] ?? "";
      if (publicId) {
        setOrderId(publicId);
        res.locals["orderId"] = publicId;
      }
      const preimage = await secrets.get(publicId);
      if (!preimage) {
        res.status(404).json(notRevealedError());
        return;
      }
      res.json({ publicId, preimage });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
