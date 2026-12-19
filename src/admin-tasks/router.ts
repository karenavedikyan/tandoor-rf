import express from "express";
import { getPool } from "../db/pool";
import { requireDatabaseReady } from "../middleware/database";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { requireAdmin } from "../middleware/require-admin";
import { csrfProtection } from "../middleware/csrf";
import { apiError, ERROR_CODES } from "../shared/errors";
import { buildAdminTaskMessageText } from "./message";
import { listAdminTasks, markAdminTaskDoneById, serializeAdminTask } from "./service";

export function createAdminTasksRouter(): express.Router {
  const router = express.Router();
  const chain = [requireDatabaseReady, requireAuth, requireAdmin] as const;

  router.get("/", ...chain, (req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const { open, done } = await listAdminTasks(pool);
      res.json({
        open: open.map(serializeAdminTask),
        done: done.map(serializeAdminTask),
        counts: { open: open.length, done: done.length },
      });
    })().catch(next);
  });

  router.post("/:id/done", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const ok = await markAdminTaskDoneById(pool, req.params.id!);
      if (!ok) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Дело не найдено или уже закрыто."));
        return;
      }
      res.json({ ok: true });
    })().catch(next);
  });

  router.get("/preview-message", ...chain, (req, res) => {
    const title = String(req.query.title ?? "");
    const todo = String(req.query.todo ?? "");
    const path = String(req.query.path ?? "/");
    res.json({ text: buildAdminTaskMessageText({ title, todo, path }) });
  });

  return router;
}