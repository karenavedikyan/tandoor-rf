import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { apiError, ERROR_CODES } from "../shared/errors";
import { constantTimeEqual, loadOrkConfig } from "../ork/config";
import { kbAgentKeyMatches, loadKbConfig } from "../kb/config";
import {
  idempotencyRequestHash,
  loadIdempotencyReplay,
  parseIdempotencyKey,
  storeIdempotency,
} from "./idempotency";
import { touchAgentLastSeenById } from "./last-seen";
import { checkAgentChatRateLimit } from "./rate-limit";
import { hashAgentApiKey } from "./keys";
import {
  agentGetMe,
  agentIsRoomMember,
  agentMarkMessageRead,
  agentPostMessage,
  AgentChatGoneError,
  AgentChatNotFoundError,
  getAgentByApiKeyHash,
  getAgentByCode,
  getRoomByCode,
  listAgentMessages,
  type AgentRow,
} from "./service";
import { AgentChatValidationError, parseLimit, parseMessageText } from "./validate";

export const AGENT_CHAT_JSON_LIMIT = "64kb";
const RATE_PER_MINUTE = 60;

function sendError(res: Response, status: number, code: string, message: string): void {
  setNoStore(res);
  res.status(status).json(apiError(code, message));
}

async function resolveAgentFromBearer(
  req: Request,
  pool: Pool,
): Promise<AgentRow | "unauthorized" | "misconfigured"> {
  const header = req.header("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return "unauthorized";
  const token = match[1]!;
  const ork = loadOrkConfig();
  const kb = loadKbConfig();
  if (ork.agentApiKey && constantTimeEqual(token, ork.agentApiKey)) {
    const row = await getAgentByCode(pool, "ork");
    return row ?? "unauthorized";
  }
  if (kbAgentKeyMatches(token)) {
    if (!kb.agentApiKey) return "misconfigured";
    const row = await getAgentByCode(pool, "kb");
    return row ?? "unauthorized";
  }
  const byHash = await getAgentByApiKeyHash(pool, hashAgentApiKey(token));
  return byHash ?? "unauthorized";
}

function requireAgent(req: Request, res: Response, next: NextFunction): void {
  void (async () => {
    const pool = getPool();
    if (!pool) return sendError(res, 503, ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна.");
    const agent = await resolveAgentFromBearer(req, pool);
    if (agent === "unauthorized") return sendError(res, 401, ERROR_CODES.UNAUTHORIZED, "Неверный ключ API.");
    if (agent === "misconfigured") return sendError(res, 503, ERROR_CODES.SERVICE_UNAVAILABLE, "API не настроено.");
    const rl = checkAgentChatRateLimit(agent.id, RATE_PER_MINUTE);
    if (!rl.ok) {
      res.set("Retry-After", String(rl.retryAfterSec));
      return sendError(res, 429, ERROR_CODES.RATE_LIMITED, "Слишком много запросов.");
    }
    (req as Request & { agentChatAgent?: AgentRow }).agentChatAgent = agent;
    await touchAgentLastSeenById(pool, agent.id);
    next();
  })().catch(next);
}

type Handler = (pool: Pool, req: Request, agent: AgentRow) => Promise<{ status: number; body: unknown }>;

function run(handler: Handler, mutating = false) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const pool = getPool();
      if (!pool) return sendError(res, 503, ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна.");
      const agent = (req as Request & { agentChatAgent?: AgentRow }).agentChatAgent;
      if (!agent) return sendError(res, 401, ERROR_CODES.UNAUTHORIZED, "Неверный ключ API.");

      let key: string | null = null;
      try {
        key = parseIdempotencyKey(req.header("idempotency-key")?.trim() ?? "");
      } catch (e) {
        if (e instanceof AgentChatValidationError) return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, e.message);
        throw e;
      }
      const scopedRoute = `${req.method} ${req.originalUrl.split("?")[0]}`;
      const hash = idempotencyRequestHash(scopedRoute, req.body);
      if (key && mutating) {
        const prior = await loadIdempotencyReplay(pool, agent.id, key, scopedRoute, hash);
        if (prior === "conflict") {
          return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key уже использован с другим телом запроса.");
        }
        if (prior) {
          setNoStore(res);
          res.set("Idempotent-Replayed", "true");
          res.status(prior.status).json(prior.body);
          return;
        }
      }

      let status: number;
      let body: unknown;
      try {
        ({ status, body } = await handler(pool, req, agent));
      } catch (e) {
        if (e instanceof AgentChatValidationError) return sendError(res, 422, ERROR_CODES.VALIDATION_ERROR, e.message);
        if (e instanceof AgentChatGoneError) return sendError(res, 422, ERROR_CODES.VALIDATION_ERROR, e.message);
        if (e instanceof AgentChatNotFoundError) return sendError(res, 404, ERROR_CODES.NOT_FOUND, "Не найдено.");
        throw e;
      }
      setNoStore(res);
      res.status(status).json(body);
      if (key && mutating) await storeIdempotency(pool, agent.id, key, scopedRoute, hash, status, body);
    })().catch(next);
  };
}

export function createAgentChatAgentRouter(): express.Router {
  const router = express.Router();
  router.use(requireAgent);
  router.use(express.json({ limit: AGENT_CHAT_JSON_LIMIT }));
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (err instanceof SyntaxError || e.type === "entity.parse.failed") {
      return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, "Некорректный JSON.");
    }
    if (e.type === "entity.too.large" || e.status === 413) {
      return sendError(res, 413, ERROR_CODES.VALIDATION_ERROR, "Слишком большой запрос.");
    }
    next(err);
  });

  router.get("/me", run(async (pool, _req, agent) => {
    const me = await agentGetMe(pool, agent);
    return { status: 200, body: me };
  }));

  router.get("/messages", run(async (pool, req, agent) => {
    const afterId = Number(req.query.after_id ?? 0);
    const limit = parseLimit(req.query.limit, 50, 100);
    const safeAfter = Number.isFinite(afterId) && afterId >= 0 ? afterId : 0;
    const data = await listAgentMessages(pool, agent, safeAfter, limit);
    return { status: 200, body: data };
  }));

  router.post("/messages", run(async (pool, req, agent) => {
    const body = req.body as { channel?: string; room?: string; text?: unknown; needs_reply?: boolean };
    const channel = String(body.channel ?? "").trim();
    if (channel !== "dm" && channel !== "room") {
      throw new AgentChatValidationError("channel: dm или room.");
    }
    const text = parseMessageText(body.text);
    if (channel === "room") {
      const roomCode = String(body.room ?? "").trim();
      if (!roomCode) throw new AgentChatValidationError("Укажите room.");
      const room = await getRoomByCode(pool, roomCode);
      if (!room || !(await agentIsRoomMember(pool, agent.id, roomCode, { includeArchived: true }))) {
        throw new AgentChatNotFoundError();
      }
      if (room.archived_at || room.deleted_at) throw new AgentChatGoneError("Группа удалена.");
    }
    const out = await agentPostMessage(pool, agent, {
      channel,
      roomCode: body.room,
      text,
      needsReply: Boolean(body.needs_reply),
    });
    return { status: 201, body: out };
  }, true));

  router.post("/messages/:id/read", run(async (pool, req, agent) => {
    const messageId = Number(req.params.id);
    if (!Number.isFinite(messageId) || messageId < 1) throw new AgentChatValidationError("Некорректный id.");
    await agentMarkMessageRead(pool, agent, messageId);
    return { status: 200, body: { ok: true } };
  }, true));

  return router;
}