import express, { type NextFunction, type Request, type Response } from "express";
import { getPool } from "../../db/pool";
import { requireDatabaseReady } from "../../middleware/database";
import { setNoStore } from "../../http/no-store";
import { writeOrkAudit } from "../audit";
import { verifyOrkB24EventsSecret, loadOrkB24EventsSecret } from "./config";
import { b24WebhookRejectReason, parseB24WebhookBody } from "./parse";
import { processB24Inbound } from "./process";
import {
  b24WebhookBodyKeyHints,
  formatB24InboundProcessingError,
  formatInboundRejectedLogLine,
} from "./inbound-diagnostics";

export function createOrkB24EventsRouter(): express.Router | null {
  if (!loadOrkB24EventsSecret()) return null;
  const router = express.Router();
  router.post(
    "/b24/events/:secret",
    express.urlencoded({ extended: true, limit: "64kb" }),
    requireDatabaseReady,
    (req: Request, res: Response, next: NextFunction) => {
      setNoStore(res);
      const secret = String(req.params.secret ?? "");
      if (!verifyOrkB24EventsSecret(secret)) {
        const auditPool = getPool();
        if (auditPool) {
          void writeOrkAudit(auditPool, {
            channel: "lk",
            action: "b24.events.rejected",
            statusCode: 404,
            details: { reason: "invalid_secret" },
          }).catch(() => undefined);
        }
        res.status(404).end();
        return;
      }
      const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const parsed = parseB24WebhookBody(body);
      res.status(200).json({ ok: true });
      const pool = getPool();
      if (!parsed) {
        const reason = b24WebhookRejectReason(body) ?? "unknown_event";
        const hints = b24WebhookBodyKeyHints(body);
        console.error(formatInboundRejectedLogLine(reason, body, hints));
        if (pool) {
          void writeOrkAudit(pool, {
            channel: "lk",
            action: "b24.events.rejected",
            statusCode: 200,
            details: { reason, ...hints },
          }).catch(() => undefined);
        }
        return;
      }
      if (!pool) return;
      setImmediate(() => {
        void processB24Inbound(pool, parsed).catch((err) => {
          const formatted = formatB24InboundProcessingError(err);
          console.error(
            `ORK B24 inbound processing failed type=${formatted.errorType} message=${formatted.message}` +
              (formatted.bitrixMethod ? ` bitrixMethod=${formatted.bitrixMethod}` : "") +
              (formatted.bitrixCode ? ` bitrixCode=${formatted.bitrixCode}` : "") +
              (formatted.httpStatus ? ` httpStatus=${formatted.httpStatus}` : ""),
          );
          void writeOrkAudit(pool, {
            channel: "lk",
            action: "b24.events.failed",
            target: String(parsed.taskId),
            details: {
              kind: parsed.kind,
              reason: formatted.bitrixCode ?? formatted.errorType,
              message: formatted.message,
              bitrixMethod: formatted.bitrixMethod,
              httpStatus: formatted.httpStatus,
            },
          }).catch(() => undefined);
        });
      });
      void writeOrkAudit(pool, {
        channel: "lk",
        action: "b24.events.accepted",
        target: String(parsed.taskId),
        details: { kind: parsed.kind, via_task_chat: parsed.viaTaskChat },
      }).catch(() => undefined);
    },
  );
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (e.type === "entity.too.large" || e.status === 413) {
      setNoStore(res);
      res.status(413).json({ ok: false });
      return;
    }
    next(err);
  });
  return router;
}