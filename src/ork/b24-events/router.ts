import express, { type NextFunction, type Request, type Response } from "express";
import { getPool } from "../../db/pool";
import { requireDatabaseReady } from "../../middleware/database";
import { setNoStore } from "../../http/no-store";
import { writeOrkAudit } from "../audit";
import { verifyOrkB24EventsSecret, loadOrkB24EventsSecret } from "./config";
import { parseB24WebhookBody } from "./parse";
import { processB24Inbound } from "./process";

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
          }).catch(() => undefined);
        }
        res.status(404).end();
        return;
      }
      const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const parsed = parseB24WebhookBody(body);
      res.status(200).json({ ok: true });
      if (!parsed) return;
      const pool = getPool();
      if (!pool) return;
      setImmediate(() => {
        void processB24Inbound(pool, parsed).catch(() => {
          console.error("ORK B24 inbound processing failed");
        });
      });
      void writeOrkAudit(pool, {
        channel: "lk",
        action: "b24.events.accepted",
        target: String(parsed.taskId),
        details: { kind: parsed.kind },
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