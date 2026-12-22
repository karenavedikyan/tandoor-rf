import express, { type NextFunction, type Request, type Response } from "express";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { apiError } from "../shared/errors";
import { writeOrkAudit } from "./audit";
import { constantTimeEqual, loadOrkConfig, ORK_AGENT_JSON_LIMIT } from "./config";
import {
  parseAgentZoneCategories,
  parseAgentZoneStages,
  syncAgentCatalog,
  type AgentCatalogItem,
} from "./agents-catalog";
import { listApprovalRulesForAgent } from "./approval-settings";
import {
  addClaimLog,
  cancelApproval,
  claimLkUrl,
  createApproval,
  listApprovalsForAgent,
  loadClaimSummaryForAgent,
  notifyUser,
  OrkError,
  loadClaimAgentSnapshot,
  upsertClaim,
} from "./service";
import {
  cancelAgentQuestion,
  createAgentQuestion,
  getAgentQuestionForAgent,
  listAgentQuestionsForAgent,
  streamAgentQuestionFile,
} from "./agent-questions";
import { OrkValidationError, parseAgentQuestionInput, parseApprovalInput, parseB24Id, parseClaimInput, parseClaimLogInput, parseText } from "./validate";
import type { Pool } from "pg";
import { loadOrkExecutor } from "./executor";
import {
  idempotencyRequestHash,
  loadIdempotencyReplay,
  parseIdempotencyKey,
  storeIdempotency,
} from "./api-idempotency";
import { ensureOrkStageCache, listOrkStagesForAgentApi } from "./stage-registry";
import { assertB24FileLinkedToTask, streamB24FileToResponse } from "./b24-events/files";
import { loadClaimAgentIntakeBundle } from "./claim-agent-intake-api";
import { listClaimAttachments, streamClaimAttachment } from "./claim-attachments";
import { listClaimChatMessages, markClaimChatReadByAgent, postClaimChatByAgent } from "./claim-chat";
import { resolveAgentChatListThread } from "./claim-chat-threads";
import { touchBuiltinAgentLastSeen } from "../agent-chat/last-seen";

type Handler = (pool: Pool, req: Request) => Promise<{ status: number; body: unknown }>;

function sendError(res: Response, status: number, code: string, message: string): void {
  setNoStore(res);
  res.status(status).json(apiError(code, message));
}

function run(route: string, handler: Handler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const pool = getPool();
      if (!pool) return sendError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      const mutating = req.method !== "GET";
      let key: string | null = null;
      try {
        key = parseIdempotencyKey(req.header("idempotency-key")?.trim() ?? "");
      } catch (error) {
        if (error instanceof OrkValidationError) {
          return sendError(res, 400, "VALIDATION_ERROR", error.message);
        }
        throw error;
      }
      const scopedRoute = `${req.method} ${req.originalUrl.split("?")[0]}`;
      const hash = idempotencyRequestHash(scopedRoute, req.body);
      if (key && mutating) {
        const prior = await loadIdempotencyReplay(pool, key, scopedRoute, hash);
        if (prior === "conflict") {
          return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key уже использован с другим телом запроса.");
        }
        if (prior) {
          setNoStore(res);
          res.set("Idempotent-Replayed", "true");
          res.status(prior.status).json(prior.body);
          await writeOrkAudit(pool, { channel: "agent_api", action: `${route}.replay`, statusCode: prior.status, details: { idempotency: true } });
          return;
        }
      }
      let status: number;
      let body: unknown;
      try {
        ({ status, body } = await handler(pool, req));
      } catch (error) {
        if (error instanceof OrkValidationError) {
          status = 422;
          body = apiError("VALIDATION_ERROR", error.message);
        } else if (error instanceof OrkError) {
          status = error.status;
          body = error.details ? { ...apiError(error.code, error.message), ...error.details } : apiError(error.code, error.message);
        } else {
          throw error;
        }
      }
      if (key && mutating) {
        await storeIdempotency(pool, key, scopedRoute, hash, status, body);
      }
      await writeOrkAudit(pool, {
        channel: "agent_api",
        action: route,
        target: typeof req.params.id === "string" ? req.params.id : typeof req.params.taskId === "string" ? req.params.taskId : null,
        statusCode: status,
        details: { idempotency: Boolean(key) },
      });
      setNoStore(res);
      res.status(status).json(body);
    })().catch(next);
  };
}

function requireAgentKey(req: Request, res: Response, next: NextFunction): void {
  const config = loadOrkConfig();
  if (!config.enabled) return sendError(res, 404, "NOT_FOUND", "Not found");
  if (!config.agentApiKey) return sendError(res, 503, "SERVICE_UNAVAILABLE", "API агента не настроено.");
  const header = req.header("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match || !constantTimeEqual(match[1]!, config.agentApiKey)) {
    const pool = getPool();
    if (pool) void writeOrkAudit(pool, { channel: "agent_api", action: "auth.rejected", statusCode: 401 });
    return sendError(res, 401, "UNAUTHORIZED", "Неверный ключ API.");
  }
  next();
}

/** REST API for the ORK AI agent: /api/ork/v1. Only the claims section, separate Bearer key. */
export function createOrkAgentApiRouter(): express.Router {
  const router = express.Router();
  router.use(requireAgentKey);
  router.use((req, res, next) => {
    res.on("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        const pool = getPool();
        if (pool) void touchBuiltinAgentLastSeen(pool, "ork");
      }
    });
    next();
  });
  router.use(express.json({ limit: ORK_AGENT_JSON_LIMIT }));
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (err instanceof SyntaxError || e.type === "entity.parse.failed") return sendError(res, 400, "VALIDATION_ERROR", "Некорректный JSON.");
    if (e.type === "entity.too.large" || e.status === 413) return sendError(res, 413, "VALIDATION_ERROR", "Слишком большой запрос.");
    next(err);
  });

  router.get("/executor", run("executor.get", async (pool) => {
    const executor = await loadOrkExecutor(pool);
    return { status: 200, body: { executor, active: executor === "agents" } };
  }));

  router.get("/stages", run("stages.list", async (pool) => {
    await ensureOrkStageCache(pool);
    return { status: 200, body: { items: listOrkStagesForAgentApi() } };
  }));

  router.use((_req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) return sendError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      if ((await loadOrkExecutor(pool)) !== "agents") {
        return sendError(res, 409, "EXECUTOR_INACTIVE", "Исполнитель ОРК — не агенты.");
      }
      next();
    })().catch(next);
  });

  router.get("/claims/:taskId", run("claims.get", async (pool, req) => {
    const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
    if (!taskId) throw new OrkValidationError("Поле b24_task_id обязательно.");
    const includeArchived = req.query.include_archived === "1";
    const row = await pool.query<{ id: string; archived_at: Date | null; deleted_at: Date | null; test_mode: boolean }>(
      `SELECT id::text, archived_at, deleted_at, test_mode FROM ork_claims WHERE b24_task_id = $1`,
      [taskId],
    );
    if (!row.rows[0]) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const lc = row.rows[0];
    if (!includeArchived && (lc.archived_at || lc.deleted_at)) {
      throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    }
    const snapshot = await loadClaimAgentSnapshot(pool, row.rows[0].id);
    const summary = await loadClaimSummaryForAgent(pool, taskId!);
    const bundle = await loadClaimAgentIntakeBundle(pool, row.rows[0].id);
    return {
      status: 200,
      body: {
        claim_id: row.rows[0].id,
        lk_url: claimLkUrl(row.rows[0].id),
        test_mode: row.rows[0].test_mode,
        stage: summary?.stage ?? null,
        stage_title: summary?.stage_title ?? "",
        agent_title: summary?.agent_title ?? null,
        ...snapshot,
        ...(bundle ?? {}),
      },
    };
  }));

  router.put("/claims/:taskId", run("claims.put", async (pool, req) => {
    const input = parseClaimInput(String(req.params.taskId), req.body);
    const { claimId, created } = await upsertClaim(pool, input);
    const snapshot = await loadClaimAgentSnapshot(pool, claimId);
    return {
      status: created ? 201 : 200,
      body: { claim_id: claimId, lk_url: claimLkUrl(claimId), ...snapshot },
    };
  }));

  router.post("/claims/:taskId/log", run("claims.log", async (pool, req) => {
    const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
    const logInput = parseClaimLogInput(req.body);
    const { eventId } = await addClaimLog(pool, taskId!, logInput.text, logInput.agentCode);
    return { status: 201, body: { event_id: eventId } };
  }));

  router.post("/approvals", run("approvals.create", async (pool, req) => {
    const input = parseApprovalInput(req.body);
    const created = await createApproval(pool, input);
    return { status: 201, body: { approval_id: created.approvalId, status: created.status } };
  }));

  router.get("/approvals", run("approvals.list", async (pool, req) => {
    const statusRaw = typeof req.query.status === "string" ? req.query.status : "";
    if (statusRaw && !["pending", "decided", "cancelled"].includes(statusRaw)) {
      throw new OrkValidationError("status: pending | decided | cancelled.");
    }
    const sinceRaw = typeof req.query.since === "string" ? req.query.since.trim() : "";
    let since: string | null = null;
    if (sinceRaw) {
      const t = Date.parse(sinceRaw);
      if (!Number.isFinite(t)) throw new OrkValidationError("since: ожидается дата ISO 8601.");
      since = new Date(t).toISOString();
    }
    const includeArchived = req.query.include_archived === "1";
    const items = await listApprovalsForAgent(pool, (statusRaw || null) as "pending" | null, since, includeArchived);
    return { status: 200, body: { items } };
  }));

  router.post("/approvals/:id/cancel", run("approvals.cancel", async (pool, req) => {
    const id = String(req.params.id);
    if (!/^apr_[A-Za-z0-9]{8,40}$/.test(id)) throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    const r = await cancelApproval(pool, id);
    return { status: 200, body: { approval_id: id, status: r.status } };
  }));

  router.post("/questions", run("questions.create", async (pool, req) => {
    const input = parseAgentQuestionInput(req.body);
    const created = await createAgentQuestion(pool, input);
    return {
      status: 201,
      body: { question_id: created.questionId, status: created.status, addressee: created.addressee },
    };
  }));

  router.get("/questions", run("questions.list", async (pool, req) => {
    const statusRaw = typeof req.query.status === "string" ? req.query.status : "";
    if (statusRaw && !["open", "answered", "cancelled"].includes(statusRaw)) {
      throw new OrkValidationError("status: open | answered | cancelled.");
    }
    const sinceRaw = typeof req.query.since === "string" ? req.query.since.trim() : "";
    let since: string | null = null;
    if (sinceRaw) {
      const t = Date.parse(sinceRaw);
      if (!Number.isFinite(t)) throw new OrkValidationError("since: ожидается дата ISO 8601.");
      since = new Date(t).toISOString();
    }
    const includeArchived = req.query.include_archived === "1";
    const items = await listAgentQuestionsForAgent(
      pool,
      (statusRaw || null) as "open" | null,
      since,
      includeArchived,
    );
    return { status: 200, body: { items } };
  }));

  router.get("/questions/:id", run("questions.get", async (pool, req) => {
    const id = String(req.params.id);
    if (!/^aq_[A-Za-z0-9]{8,40}$/.test(id)) throw new OrkError(404, "NOT_FOUND", "Вопрос не найден.");
    const row = await getAgentQuestionForAgent(pool, id);
    if (!row) throw new OrkError(404, "NOT_FOUND", "Вопрос не найден.");
    return { status: 200, body: row };
  }));

  router.get("/questions/:id/files/:fileId", (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const pool = getPool();
      if (!pool) return sendError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      try {
        const id = String(req.params.id);
        const fileId = String(req.params.fileId);
        if (!/^aq_[A-Za-z0-9]{8,40}$/.test(id)) return sendError(res, 404, "NOT_FOUND", "Вопрос не найден.");
        await streamAgentQuestionFile(pool, id, fileId, res);
        await writeOrkAudit(pool, { channel: "agent_api", action: "questions.file", target: id, statusCode: 200 });
      } catch (error) {
        if (error instanceof OrkError) return sendError(res, error.status, error.code, error.message);
        next(error);
      }
    })().catch(next);
  });

  router.post("/questions/:id/cancel", run("questions.cancel", async (pool, req) => {
    const id = String(req.params.id);
    if (!/^aq_[A-Za-z0-9]{8,40}$/.test(id)) throw new OrkError(404, "NOT_FOUND", "Вопрос не найден.");
    const r = await cancelAgentQuestion(pool, id);
    return { status: 200, body: { question_id: id, status: r.status } };
  }));

  router.put("/agents", run("agents.sync", async (pool, req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const raw = body.items ?? body.agents;
    if (!Array.isArray(raw)) throw new OrkValidationError("Ожидается массив agents/items.");
    const items: AgentCatalogItem[] = raw.map((row, i) => {
      if (!row || typeof row !== "object") throw new OrkValidationError(`agents[${i}] должен быть объектом.`);
      const o = row as Record<string, unknown>;
      const code = String(o.code ?? "").trim();
      if (!/^[a-z][a-z0-9_]{1,31}$/.test(code)) throw new OrkValidationError(`agents[${i}].code: латиница.`);
      const prefix = `agents[${i}]`;
      return {
        code,
        section: String(o.section ?? "ork"),
        title: String(o.title ?? code),
        responsibility: String(o.responsibility ?? o.zone ?? ""),
        sort_order: Number(o.sort_order ?? i + 1),
        active: o.active !== false,
        stages: parseAgentZoneStages(o.stages, `${prefix}.stages`),
        categories: parseAgentZoneCategories(o.categories, `${prefix}.categories`),
      };
    });
    const r = await syncAgentCatalog(pool, items);
    return { status: 200, body: { ok: true, ...r } };
  }));

  router.get("/approval-rules", run("approval_rules.list", async (pool) => ({
    status: 200,
    body: { items: await listApprovalRulesForAgent(pool) },
  })));

  router.get("/claims/:taskId/attachments", run("claims.attachments.list", async (pool, req) => {
    const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
    const row = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    if (!row.rows[0]) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const items = await listClaimAttachments(pool, row.rows[0].id);
    return {
      status: 200,
      body: {
        items: items.map((a) => ({
          id: a.id,
          source: a.source,
          name: a.name,
          size: a.byte_size,
          mime: a.mime_type,
          kind: a.kind,
          b24_file_id: a.b24_file_id ? Number(a.b24_file_id) : null,
          created_at: a.created_at,
        })),
      },
    };
  }));

  router.get("/claims/:taskId/attachments/:id", (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const pool = getPool();
      if (!pool) return sendError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
      const row = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
      if (!row.rows[0]) return sendError(res, 404, "NOT_FOUND", "Претензия не найдена.");
      await streamClaimAttachment(pool, row.rows[0].id, String(req.params.id), res);
    })().catch(next);
  });

  router.get("/claims/:taskId/chat", run("claims.chat.list", async (pool, req) => {
    const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
    const row = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    if (!row.rows[0]) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const afterRaw = typeof req.query.after_id === "string" ? Number(req.query.after_id) : 0;
    const afterId = Number.isFinite(afterRaw) && afterRaw > 0 ? afterRaw : 0;
    const threadIdRaw = req.query.thread_id;
    let threadQuery: number | null = null;
    if (threadIdRaw !== undefined && threadIdRaw !== null && String(threadIdRaw).trim() !== "") {
      const threadRaw = Number(String(threadIdRaw));
      if (!Number.isFinite(threadRaw) || threadRaw <= 0) {
        throw new OrkValidationError("Некорректный thread_id.");
      }
      threadQuery = threadRaw;
    }
    const code = typeof req.query.agent_code === "string" ? req.query.agent_code.trim() : "";
    const threadId = await resolveAgentChatListThread(pool, row.rows[0].id, threadQuery, code || null);
    const messages = await listClaimChatMessages(
      pool,
      row.rows[0].id,
      afterId,
      threadId ?? undefined,
      code ? { agent_code: code } : null,
    );
    return { status: 200, body: { messages, ...(threadId ? { thread_id: threadId } : {}) } };
  }));

  router.post("/claims/:taskId/chat", run("claims.chat.post", async (pool, req) => {
    const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
    if (!taskId) throw new OrkValidationError("Поле b24_task_id обязательно.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = parseText(body.text, "text", 8000);
    const agentCode = typeof body.agent_code === "string" ? body.agent_code.trim() : "";
    if (!agentCode) throw new OrkValidationError("agent_code обязателен.");
    const replyRaw = body.reply_to;
    const reply_to =
      replyRaw === undefined || replyRaw === null
        ? null
        : typeof replyRaw === "number"
          ? replyRaw
          : Number(String(replyRaw));
    const threadRaw = body.thread_id;
    const thread_id =
      threadRaw === undefined || threadRaw === null
        ? null
        : typeof threadRaw === "number"
          ? threadRaw
          : Number(String(threadRaw));
    const b24Link = typeof body.b24_link === "string" ? body.b24_link.trim() : "";
    const r = await postClaimChatByAgent(pool, taskId, {
      text,
      agent_code: agentCode,
      reply_to: Number.isFinite(reply_to) && reply_to! > 0 ? reply_to! : null,
      thread_id: Number.isFinite(thread_id) && thread_id! > 0 ? thread_id! : null,
      b24_link: b24Link || null,
    });
    return { status: 201, body: r };
  }));

  router.post("/claims/:taskId/chat/read", run("claims.chat.read", async (pool, req) => {
    const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const agentCode = typeof body.agent_code === "string" ? body.agent_code.trim() : "";
    if (!agentCode) throw new OrkValidationError("agent_code обязателен.");
    const threadId = Number(body.thread_id);
    const upToId = Number(body.up_to_id);
    if (!Number.isFinite(threadId) || threadId <= 0 || !Number.isFinite(upToId) || upToId <= 0) {
      throw new OrkValidationError("thread_id и up_to_id обязательны.");
    }
    if (!taskId) throw new OrkValidationError("Поле b24_task_id обязательно.");
    await markClaimChatReadByAgent(pool, taskId, { thread_id: threadId, up_to_id: upToId, agent_code: agentCode });
    return { status: 204, body: null };
  }));

  router.get("/claims/:taskId/b24-files/:fileId", (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const pool = getPool();
      if (!pool) return sendError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      const taskId = parseB24Id(String(req.params.taskId), "b24_task_id");
      const fileId = String(req.params.fileId ?? "").trim();
      if (!taskId || !fileId || !/^\d+$/.test(fileId)) {
        return sendError(res, 422, "VALIDATION_ERROR", "Некорректный идентификатор.");
      }
      const linked = await assertB24FileLinkedToTask(pool, taskId, fileId);
      if (!linked.ok) return sendError(res, 404, "NOT_FOUND", "Файл не найден.");
      const streamed = await streamB24FileToResponse(res, fileId);
      if (streamed.status === 200) return;
      const code = streamed.code ?? "ERROR";
      const message =
        streamed.status === 415
          ? "Тип файла не поддерживается."
          : streamed.status === 413
            ? "Файл слишком большой."
            : "Файл Б24 недоступен.";
      if (!res.headersSent) sendError(res, streamed.status, code, message);
    })().catch(next);
  });

  router.post("/notify", run("notify", async (pool, req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const b24 = parseB24Id(body.b24_user_id, "b24_user_id");
    if (!b24) throw new OrkValidationError("Поле b24_user_id обязательно.");
    const claim = parseB24Id(body.claim_b24_task_id, "claim_b24_task_id");
    const r = await notifyUser(pool, b24, parseText(body.text, "text", 3000), claim);
    return { status: 201, body: { status: r.status } };
  }));

  router.use((_req: Request, res: Response) => sendError(res, 404, "NOT_FOUND", "Not found"));
  return router;
}
