import { Router } from "express";
import type { Request, Response } from "express";
import { registry } from "../metrics.js";
import { redactErrorForLog } from "../logging/redact.js";

const MAX_ERROR_MESSAGE_LENGTH = 512;

function boundedErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactErrorForLog(err);
  const message = redacted.message || raw;
  const singleLine = message.replace(/[\r\n]+/g, " ").trim();
  if (singleLine.length <= MAX_ERROR_MESSAGE_LENGTH) {
    return singleLine;
  }
  return `${singleLine.slice(0, MAX_ERROR_MESSAGE_LENGTH)}… [truncated ${singleLine.length - MAX_ERROR_MESSAGE_LENGTH} chars]`;
}

export function metricsRouter(): Router {
  const router = Router();

  router.get("/metrics", async (_req: Request, res: Response) => {
    try {
      const output = await registry.metrics();
      res.set("Content-Type", registry.contentType);
      res.end(output);
    } catch (err: unknown) {
      const message = boundedErrorMessage(err);
      res.status(500).end(
        `# Error collecting metrics\n# ${message}\n`
      );
    }
  });

  return router;
}