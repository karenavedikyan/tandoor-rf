import express from "express";
import { getPool } from "../db/pool";
import { requireDatabaseReady } from "../middleware/database";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { requireAdmin } from "../middleware/require-admin";
import { csrfProtection } from "../middleware/csrf";
import { apiError, ERROR_CODES } from "../shared/errors";
import { writeAgentChatAudit } from "./audit";
import {
  adminCreateConnectAgent,
  adminCreateGroup,
  adminDeleteAgent,
  adminUpdateConnectAgent,
  buildAgentConnectInstruction,
  parseConnectFormBody,
  adminDeleteGroup,
  adminMarkRead,
  adminPostMessage,
  adminRegenerateAgentKey,
  adminSaveAgentSignal,
  adminDisableAgentSignal,
  adminUpdateGroup,
  AgentChatConflictError,
  AgentChatGoneError,
  AgentChatNotFoundError,
  buildAdminState,
  listAdminMessages,
} from "./service";
import {
  AgentChatValidationError,
  parseGroupMemberCodes,
  parseGroupName,
  parseLimit,
  parseMessageText,
} from "./validate";

function handleAgentChatError(
  res: express.Response,
  e: unknown,
): boolean {
  if (e instanceof AgentChatValidationError) {
    res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, e.message));
    return true;
  }
  if (e instanceof AgentChatGoneError) {
    res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, e.message));
    return true;
  }
  if (e instanceof AgentChatNotFoundError) {
    res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
    return true;
  }
  if (e instanceof AgentChatConflictError) {
    res.status(e.status).json(apiError("CONFLICT", e.message));
    return true;
  }
  return false;
}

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
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите группу или агента, не оба."));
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
        if (handleAgentChatError(res, e)) return;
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
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите группу или агента."));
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
        if (handleAgentChatError(res, e)) return;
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
        if (handleAgentChatError(res, e)) return;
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
        res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите группу или агента."));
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
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.post("/agents", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      try {
        const input = parseConnectFormBody(req.body);
        const created = await adminCreateConnectAgent(pool, input);
        await writeAgentChatAudit(pool, {
          action: "agent_chat.agent_create",
          actorUserId: req.authUser!.id,
          target: created.code,
          details: {
            name: created.name,
            ork_team: input.ork_team,
            perm_read_claims: input.perm_read_claims,
            perm_write_stage_chat: input.perm_write_stage_chat,
            perm_give_conclusion: input.perm_give_conclusion,
          },
        });
        const instruction = await buildAgentConnectInstruction(pool, created.id);
        res.status(201).json({
          id: created.id,
          code: created.code,
          name: created.name,
          api_key: created.api_key,
          instruction,
          agent: created.agent,
        });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.patch("/agents/:id", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const agentId = String(req.params.id ?? "").trim();
      if (!agentId) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
        return;
      }
      try {
        const input = parseConnectFormBody(req.body);
        const updated = await adminUpdateConnectAgent(pool, agentId, input);
        await writeAgentChatAudit(pool, {
          action: "agent_chat.agent_update",
          actorUserId: req.authUser!.id,
          target: updated.code,
          details: {
            name: updated.name,
            ork_team: input.ork_team,
            perm_read_claims: input.perm_read_claims,
            perm_write_stage_chat: input.perm_write_stage_chat,
            perm_give_conclusion: input.perm_give_conclusion,
          },
        });
        const instruction = await buildAgentConnectInstruction(pool, agentId);
        res.json({ ...updated, instruction });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.get("/agents/:id/instruction", ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const agentId = String(req.params.id ?? "").trim();
      try {
        const instruction = await buildAgentConnectInstruction(pool, agentId);
        res.json({ instruction });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.post("/agents/:id/signal", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const agentId = String(req.params.id ?? "").trim();
      if (!agentId) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
        return;
      }
      try {
        const out = await adminSaveAgentSignal(pool, agentId, req.body as { url?: unknown; token?: unknown });
        await writeAgentChatAudit(pool, {
          action: "agent_chat.signal_save",
          actorUserId: req.authUser!.id,
          target: out.code,
          details: { name: out.name, configured: out.signal.configured },
        });
        res.json({ signal: out.signal, code: out.code, name: out.name });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.post("/agents/:id/signal/disable", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const agentId = String(req.params.id ?? "").trim();
      if (!agentId) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
        return;
      }
      try {
        const out = await adminDisableAgentSignal(pool, agentId);
        await writeAgentChatAudit(pool, {
          action: "agent_chat.signal_disable",
          actorUserId: req.authUser!.id,
          target: out.code,
          details: { name: out.name },
        });
        res.json({ signal: out.signal, code: out.code, name: out.name });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.post("/agents/:id/key", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const agentId = String(req.params.id ?? "").trim();
      if (!agentId) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
        return;
      }
      try {
        const out = await adminRegenerateAgentKey(pool, agentId);
        await writeAgentChatAudit(pool, {
          action: "agent_chat.agent_key_rotate",
          actorUserId: req.authUser!.id,
          target: out.code,
          details: { name: out.name },
        });
        res.json({ api_key: out.api_key, code: out.code, name: out.name });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.delete("/agents/:id", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const agentId = String(req.params.id ?? "").trim();
      if (!agentId) {
        res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Не найдено."));
        return;
      }
      try {
        const before = await pool.query<{ code: string; name: string }>(
          `SELECT code, name FROM agent_chat_agents WHERE id = $1::uuid AND deleted_at IS NULL`,
          [agentId],
        );
        await adminDeleteAgent(pool, agentId);
        const row = before.rows[0];
        if (row) {
          await writeAgentChatAudit(pool, {
            action: "agent_chat.agent_delete",
            actorUserId: req.authUser!.id,
            target: row.code,
            details: { name: row.name },
          });
        }
        res.json({ ok: true });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.post("/groups", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const body = req.body as { name?: string; members?: unknown };
      try {
        const name = parseGroupName(body.name);
        const members = parseGroupMemberCodes(body.members);
        const created = await adminCreateGroup(pool, name, members);
        await writeAgentChatAudit(pool, {
          action: "agent_chat.group_create",
          actorUserId: req.authUser!.id,
          target: created.code,
          details: { name: created.name, members },
        });
        res.status(201).json(created);
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.patch("/groups/:id", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const groupId = String(req.params.id ?? "").trim();
      const body = req.body as { name?: string; members?: unknown };
      try {
        const name = parseGroupName(body.name);
        const members = parseGroupMemberCodes(body.members);
        const updated = await adminUpdateGroup(pool, groupId, name, members);
        await writeAgentChatAudit(pool, {
          action: "agent_chat.group_update",
          actorUserId: req.authUser!.id,
          target: updated.code,
          details: { name: updated.name, members },
        });
        res.json(updated);
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  router.delete("/groups/:id", csrfProtection, ...chain, (req: AuthenticatedRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const groupId = String(req.params.id ?? "").trim();
      try {
        const before = await pool.query<{ code: string; name: string }>(
          `SELECT code, name FROM agent_chat_rooms WHERE id = $1::uuid AND deleted_at IS NULL`,
          [groupId],
        );
        await adminDeleteGroup(pool, groupId);
        const row = before.rows[0];
        if (row) {
          await writeAgentChatAudit(pool, {
            action: "agent_chat.group_delete",
            actorUserId: req.authUser!.id,
            target: row.code,
            details: { name: row.name },
          });
        }
        res.json({ ok: true });
      } catch (e) {
        if (handleAgentChatError(res, e)) return;
        throw e;
      }
    })().catch(next);
  });

  return router;
}