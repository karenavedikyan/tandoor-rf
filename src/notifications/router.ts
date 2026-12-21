import express from "express";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { requireDatabaseReady } from "../middleware/database";
import { csrfProtection } from "../middleware/csrf";
import { attachAccessContext, blockPreviewWrites, type AccessRequest } from "../access/middleware";
import { apiError, ERROR_CODES } from "../shared/errors";
import { isInternalLkRole } from "../shared/user";
import { buildNotificationsFeed, buildNotificationSummary } from "./feed";
import { effectiveNotificationUser, toAssignmentActor } from "./effective-actor";
import { markAllStoredFreshRead, markStoredRead } from "./sources/stored";

export function createNotificationsRouter(): express.Router {
  const router = express.Router();
  const readChain = [requireDatabaseReady, requireAuth, attachAccessContext];
  const writeChain = [...readChain, blockPreviewWrites, csrfProtection];

  router.get("/", ...readChain, (req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        setNoStore(res);
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const authUser = (req as AuthenticatedRequest).authUser!;
      if (!isInternalLkRole(authUser.role)) {
        setNoStore(res);
        res.status(403).json(apiError(ERROR_CODES.FORBIDDEN, "Недоступно."));
        return;
      }
      const access = (req as AccessRequest).accessContext!;
      setNoStore(res);
      if (req.query.summary === "1") {
        res.json(await buildNotificationSummary(pool, authUser, access));
        return;
      }
      res.json(await buildNotificationsFeed(pool, authUser, access));
    })().catch(next);
  });

  router.post("/read", ...writeChain, (req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        setNoStore(res);
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const authUser = (req as AuthenticatedRequest).authUser!;
      if (!isInternalLkRole(authUser.role)) {
        setNoStore(res);
        res.status(403).json(apiError(ERROR_CODES.FORBIDDEN, "Недоступно."));
        return;
      }
      const body = (req.body ?? {}) as { ids?: string[]; all?: boolean };
      const access = (req as AccessRequest).accessContext!;
      const user = effectiveNotificationUser(authUser, access);
      const assignmentActor = toAssignmentActor(user);
      if (body.all) {
        await markAllStoredFreshRead(pool, user.id, assignmentActor);
      } else if (Array.isArray(body.ids) && body.ids.length) {
        await markStoredRead(pool, user.id, body.ids, assignmentActor);
      }
      setNoStore(res);
      res.json({ ok: true });
    })().catch(next);
  });

  return router;
}