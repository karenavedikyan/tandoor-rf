import express from "express";
import { getPool } from "../db/pool";
import { requireDatabaseReady } from "../middleware/database";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { requireAdmin } from "../middleware/require-admin";
import { csrfProtection } from "../middleware/csrf";
import { apiError, ERROR_CODES } from "../shared/errors";
import {
  adminMarkRead,
  adminPostMessage,
  AgentChatNotFoundError,
  buildAdminState,
  listAdminMessages,
} from "./service";
import { AgentChatValidationError, parseLimit, parseMessageText } from "./validate";

export function createAgentChatAdminRouter(): express.Router {
  const router = express.Router();
  const chain = [requireDatabaseReady, requireAuth, requireAdmin] as const;

  router.get("/state", ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const state = await buildAdminState(pool, req.authUser!.id);
      res.json(state);
    })().catch(next);
  });

  router.get("/messages", ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const room = String(req.query.room ?? "").trim() || undefined;
      const agent = String(req.query.agent ?? "").trim() || undefined;
      if (room && agent) {
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите комнату или агента, не оба."));
        return;
      }
      if (!room && !agent) {
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите room или agent."));
        return;
      }
      const beforeRaw = req.query.before;
      const before = beforeRaw != null && beforeRaw !== "" ? Number(beforeRaw) : undefined;
      const limit = parseLimit(req.query.limit, 50, 100);
      try {
        const data = await listAdminMessages(pool, req.authUser!.id, { roomCode: room, agentCode: agent, before, limit });
        res.json(data);
      } catch (e) {
        if (e instanceof AgentChatNotFoundError) {
          res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
          return;
        }
        throw e;
      }
    })().catch(next);
  });

  router.post("/messages", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const body = req.body as { room?: string; agent?: string; text?: string };
      const room = String(body.room ?? "").trim() || undefined;
      const agent = String(body.agent ?? "").trim() || undefined;
      if (room && agent) {
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите комнату или агента."));
        return;
      }
      if (!room && !agent) {
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите room или agent."));
        return;
      }
      let text: string;
      try {
        text = parseMessageText(body.text);
      } catch (e) {
        if (e instanceof AgentChatValidationError) {
          res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, e.message));
          return;
        }
        throw e;
      }
      try {
        const out = await adminPostMessage(pool, req.authUser!.id, req.authUser!.fullName, {
          roomCode: room,
          agentCode: agent,
          text,
        });
        res.status(201).json(out);
      } catch (e) {
        if (e instanceof AgentChatNotFoundError) {
          res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
          return;
        }
        throw e;
      }
    })().catch(next);
  });

  router.post("/read", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const body = req.body as { room?: string; agent?: string; up_to_id?: number };
      const room = String(body.room ?? "").trim() || undefined;
      const agent = String(body.agent ?? "").trim() || undefined;
      const upToId = Number(body.up_to_id);
      if (!Number.isFinite(upToId) || upToId < 1) {
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите up_to_id."));
        return;
      }
      if (room && agent) {
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите комнату или агента."));
        return;
      }
      if (!room && !agent) {
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите room или agent."));
        return;
      }
      try {
        await adminMarkRead(pool, req.authUser!.id, { roomCode: room, agentCode: agent, upToId });
        res.json({ ok: true });
      } catch (e) {
        if (e instanceof AgentChatNotFoundError) {
          res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
          return;
        }
        throw e;
      }
    })().catch(next);
  });

  return router;
}