import express from "express";
import { getPool } from "../db/pool";
import { requireDatabaseReady } from "../middleware/database";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { requireAdmin } from "../middleware/require-admin";
import { csrfProtection } from "../middleware/csrf";
import { apiError, ERROR_CODES } from "../shared/errors";
import { OrkError } from "../ork/errors";
import { reloadAdminTask, runAdminTaskAction } from "./actions";
import { buildAdminTaskContext } from "./context";
import { buildAdminTaskMessengerText } from "./message";
import { buildAdminTaskMaxOutboxDelivery } from "./messenger/outbox-build";
import { adminTaskLkUrl, adminTaskTestPrefix, buildAdminTaskMessengerBody } from "./messenger/presentation";
import { listAdminTaskLkNotifications, markAdminTaskLkNotificationsRead } from "./lk-notifications";
import { enrichAdminTasksWithSubjects } from "./subject";
import { loadOrkConfig } from "../ork/config";
import { enrichAdminTasksDoneMeta } from "./done-meta";
import { applyAdminTaskOutcome, getAdminTaskById, listAdminTasks, markAdminTaskDoneById, serializeAdminTask } from "./service";

function mapActionError(error: unknown, res: express.Response, next: express.NextFunction): void {
  if (error instanceof OrkError) {
    res.status(error.status).json(apiError(error.code, error.message));
    return;
  }
  next(error);
}

export function createAdminTasksRouter(): express.Router {
  const router = express.Router();
  const chain = [requireDatabaseReady, requireAuth, requireAdmin] as const;

  router.get("/notifications", ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const unreadOnly = String(req.query.unread ?? "") === "1";
      const items = await listAdminTaskLkNotifications(pool, req.authUser!.id, unreadOnly);
      res.json({ items });
    })().catch(next);
  });

  router.patch("/notifications", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const ids = Array.isArray((req.body as { ids?: string[] })?.ids)
        ? ((req.body as { ids: string[] }).ids ?? []).slice(0, 50)
        : [];
      await markAdminTaskLkNotificationsRead(pool, req.authUser!.id, ids);
      res.json({ ok: true });
    })().catch(next);
  });

  router.get("/preview-message", ...chain, (req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const taskId = String(req.query.taskId ?? "");
      if (!taskId) {
        const title = String(req.query.title ?? "");
        const todo = String(req.query.todo ?? "");
        const subject = String(req.query.subject ?? title);
        res.json({
          text: buildAdminTaskMessengerText({ title, subject, todo, testPrefix: adminTaskTestPrefix() }),
          buttons: [],
        });
        return;
      }
      const row = await getAdminTaskById(pool, taskId);
      if (!row) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Дело не найдено."));
        return;
      }
      const channel = String(req.query.channel ?? "max");
      const subjects = await enrichAdminTasksWithSubjects(pool, [row]);
      const text = buildAdminTaskMessengerBody({
        title: row.title,
        subject: subjects.get(row.id) ?? row.title,
        todo: row.todo,
      });
      if (channel === "bell") {
        res.json({ text, buttons: [] });
        return;
      }
      const origin = loadOrkConfig().publicOrigin;
      const client = await pool.connect();
      let delivery;
      try {
        delivery = await buildAdminTaskMaxOutboxDelivery(client, { taskId: row.id }, origin);
      } finally {
        client.release();
      }
      res.json({
        text: delivery.text,
        buttons: (delivery.inlineButtons ?? []).flat().map((b) => ({
          label: b.text,
          kind: b.type,
          payload: b.type === "callback" ? b.payload : null,
          url: b.type === "link" ? b.url : adminTaskLkUrl(origin, row.id),
        })),
      });
    })().catch(next);
  });

  router.get("/", ...chain, (req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const { open, done } = await listAdminTasks(pool);
      const all = open.concat(done);
      const subjects = await enrichAdminTasksWithSubjects(pool, all);
      const doneMeta = await enrichAdminTasksDoneMeta(pool, done);
      res.json({
        open: open.map((row) => serializeAdminTask(row, { subject: subjects.get(row.id) })),
        done: done.map((row) => {
          const meta = doneMeta.get(row.id);
          return serializeAdminTask(row, {
            subject: subjects.get(row.id),
            resolutionLine: meta?.resolution_line,
            doneByName: meta?.done_by_name,
          });
        }),
        counts: { open: open.length, done: done.length },
      });
    })().catch(next);
  });

  router.get("/:id/context", ...chain, (req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const row = await getAdminTaskById(pool, req.params.id!);
      if (!row) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Дело не найдено."));
        return;
      }
      if (row.status !== "open") {
        res.status(409).json(apiError("CONFLICT", "Дело уже закрыто."));
        return;
      }
      const context = await buildAdminTaskContext(pool, row);
      if (!context) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Контекст для дела недоступен."));
        return;
      }
      res.json({ context, path: row.path });
    })().catch(next);
  });

  router.post("/:id/actions/:code", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const row = await getAdminTaskById(pool, req.params.id!);
      if (!row) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Дело не найдено."));
        return;
      }
      try {
        const outcome = await runAdminTaskAction(pool, row, req.params.code!, req.authUser!.id);
        const updated = await reloadAdminTask(pool, row.id);
        const subject = updated ? (await enrichAdminTasksWithSubjects(pool, [updated])).get(updated.id) : undefined;
        const doneOne = updated && updated.status === "done" ? await enrichAdminTasksDoneMeta(pool, [updated]) : new Map();
        const meta = updated ? doneOne.get(updated.id) : undefined;
        res.json({
          ok: true,
          closed: outcome.closed,
          result_text: outcome.result_text,
          notice: outcome.notice ?? null,
          task: updated
            ? serializeAdminTask(updated, {
                subject,
                resolutionLine: meta?.resolution_line,
                doneByName: meta?.done_by_name,
              })
            : null,
        });
      } catch (error) {
        mapActionError(error, res, next);
      }
    })().catch(next);
  });

  router.post("/:id/done", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const existing = await getAdminTaskById(pool, req.params.id!);
      if (!existing) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Дело не найдено."));
        return;
      }
      if (existing.status === "done") {
        res.status(409).json(apiError("CONFLICT", "Дело уже закрыто."));
        return;
      }
      const ok = await markAdminTaskDoneById(pool, req.params.id!);
      if (!ok) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Дело не найдено."));
        return;
      }
      await applyAdminTaskOutcome(pool, req.params.id!, {
        resultText: "Отмечено вручную",
        close: true,
        doneBy: req.authUser!.id,
        doneChannel: "manual",
      });
      res.json({ ok: true });
    })().catch(next);
  });

  return router;
}