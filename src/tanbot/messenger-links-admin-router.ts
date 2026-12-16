import express, { type Request, type Response } from "express";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { requireAdmin } from "../middleware/require-admin";
import { csrfProtection } from "../middleware/csrf";
import { requireDatabaseReady } from "../middleware/database";
import { apiError, ERROR_CODES } from "../shared/errors";
import { releaseMessengerLink, searchMessengerLinks } from "./messenger-links-admin";
import type { MessengerChannel } from "./messenger-accounts";

function parseChannel(value: unknown): MessengerChannel | null {
  return value === "max" || value === "telegram" ? value : null;
}

export function createMessengerLinksAdminRouter(): express.Router {
  const router = express.Router();
  const adminChain = [requireDatabaseReady, requireAuth, requireAdmin] as const;

  router.get("/", ...adminChain, (req: Request, res: Response, next) => {
    void (async () => {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const client = await pool.connect();
      try {
        const result = await searchMessengerLinks(client, q);
        setNoStore(res);
        res.status(200).json(result);
      } catch (err) {
        const http = (err as { http?: number }).http ?? 503;
        setNoStore(res);
        res.status(http).json(
          apiError(
            http >= 500 ? ERROR_CODES.SERVICE_UNAVAILABLE : ERROR_CODES.VALIDATION_ERROR,
            err instanceof Error ? err.message : "Не удалось выполнить поиск.",
          ),
        );
        return;
      } finally {
        client.release();
      }
    })().catch(next);
  });

  router.post(
    "/release",
    ...adminChain,
    csrfProtection,
    (req: Request, res: Response, next) => {
      void (async () => {
        const authReq = req as AuthenticatedRequest;
        const channel = parseChannel((req.body as { channel?: unknown })?.channel);
        const releaseKey = String((req.body as { releaseKey?: unknown })?.releaseKey ?? "").trim();
        if (!channel || !releaseKey) {
          setNoStore(res);
          res.status(400).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите канал и привязку."));
          return;
        }
        const pool = getPool();
        if (!pool || !authReq.authUser) {
          res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
          return;
        }
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await releaseMessengerLink(client, {
            channel,
            releaseKey,
            actorUserId: authReq.authUser.id,
          });
          await client.query("COMMIT");
          setNoStore(res);
          res.status(200).json(result);
        } catch (err) {
          await client.query("ROLLBACK");
          const http = (err as { http?: number }).http ?? 503;
          setNoStore(res);
          res.status(http).json(
            apiError(
              http >= 500 ? ERROR_CODES.SERVICE_UNAVAILABLE : ERROR_CODES.VALIDATION_ERROR,
              err instanceof Error ? err.message : "Не удалось освободить привязку.",
            ),
          );
          return;
        } finally {
          client.release();
        }
      })().catch(next);
    },
  );

  return router;
}