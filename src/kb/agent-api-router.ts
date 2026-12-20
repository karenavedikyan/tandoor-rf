import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { apiError } from "../shared/errors";
import { loadOrkConfig } from "../ork/config";
import {
  kbAgentKeyMatches,
  loadKbConfig,
  orkAgentReadKeyMatches,
} from "./config";
import { KbError, KbValidationError } from "./errors";
import { touchBuiltinAgentLastSeen } from "../agent-chat/last-seen";
import {
  countEntrySources,
  createEntryFromAgent,
  createQuestion,
  getEntryById,
  listAgentQueue,
  listEntrySources,
  listEntries,
  listQuestions,
  loadUploadBlob,
  loadUploadForAgent,
  mergeEntry,
  patchEntry,
  serializeEntry,
  setUploadResult,
  confirmStaffAnswerEntry,
  incrementEntryUsed,
} from "./service";

type AgentMode = "kb_write" | "ork_read";

function sendError(res: Response, status: number, code: string, message: string): void {
  setNoStore(res);
  res.status(status).json(apiError(code, message));
}

function resolveAgentMode(req: Request): AgentMode | null {
  const header = req.header("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return null;
  const token = match[1]!;
  if (kbAgentKeyMatches(token)) return "kb_write";
  if (orkAgentReadKeyMatches(token)) return "ork_read";
  return null;
}

function requireAgent(req: Request, res: Response, next: NextFunction, write = false): void {
  const mode = resolveAgentMode(req);
  if (!mode) return sendError(res, 401, "UNAUTHORIZED", "Неверный ключ API.");
  if (write && mode !== "kb_write") {
    return sendError(res, 403, "FORBIDDEN", "Ключ только для чтения.");
  }
  const config = loadKbConfig();
  if (mode === "kb_write" && !config.agentApiKey) {
    return sendError(res, 503, "SERVICE_UNAVAILABLE", "API Библиотекаря не настроено.");
  }
  if (mode === "ork_read" && !loadOrkConfig().agentApiKey) {
    return sendError(res, 503, "SERVICE_UNAVAILABLE", "API агента не настроено.");
  }
  (req as Request & { kbAgentMode?: AgentMode }).kbAgentMode = mode;
  next();
}

function run(
  write: boolean,
  handler: (pool: Pool, req: Request) => Promise<{ status: number; body: unknown }>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const pool = getPool();
      if (!pool) return sendError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      try {
        const { status, body } = await handler(pool, req);
        setNoStore(res);
        res.status(status).json(body);
      } catch (error) {
        if (error instanceof KbValidationError) return sendError(res, 422, "VALIDATION_ERROR", error.message);
        if (error instanceof KbError) return sendError(res, error.status, error.code, error.message);
        next(error);
      }
    })().catch(next);
  };
}

export function createKbAgentApiRouter(): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: "512kb" }));
  router.use((req, res, next) => {
    res.on("finish", () => {
      const mode = (req as Request & { kbAgentMode?: AgentMode }).kbAgentMode;
      if (res.statusCode >= 200 && res.statusCode < 400 && mode === "kb_write") {
        const pool = getPool();
        if (pool) void touchBuiltinAgentLastSeen(pool, "kb");
      }
    });
    next();
  });

  router.get("/uploads", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    const state = String(req.query.state ?? "queue");
    if (state !== "queue") throw new KbValidationError("Поддерживается state=queue.");
    const config = loadKbConfig();
    const items = await listAgentQueue(pool, config.publicOrigin);
    return { status: 200, body: { items } };
  }));

  router.get("/uploads/:id/file", (req, res, next) => requireAgent(req, res, next, true), async (req, res, next) => {
    try {
      const pool = getPool();
      if (!pool) return sendError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      const up = await loadUploadForAgent(pool, req.params.id!);
      if (!up || up.kind !== "file") return sendError(res, 404, "NOT_FOUND", "Файл не найден.");
      const buf = await loadUploadBlob(pool, req.params.id!);
      if (!buf) return sendError(res, 404, "NOT_FOUND", "Файл не найден.");
      setNoStore(res);
      res.set("Content-Type", (up.mime_type as string) || "application/octet-stream");
      res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(String(up.name))}`);
      res.status(200).send(buf);
    } catch (e) {
      next(e);
    }
  });

  router.post("/uploads/:id/result", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    const state = String(req.body?.state ?? "");
    const result = typeof req.body?.result === "string" ? req.body.result : null;
    await setUploadResult(pool, req.params.id!, state, result);
    return { status: 200, body: { ok: true } };
  }));

  router.get("/entries", (req, res, next) => requireAgent(req, res, next, false), run(false, async (pool, req) => {
    const items = await listEntries(pool, {
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      type: typeof req.query.type === "string" ? req.query.type : undefined,
      tag: typeof req.query.tag === "string" ? req.query.tag : undefined,
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      department: typeof req.query.department === "string" ? req.query.department : undefined,
      includeArchive: req.query.status === "archive",
    });
    const enriched = await Promise.all(
      items.map(async (e) => {
        const srcN = await countEntrySources(pool, e.id);
        return { ...serializeEntry(e, { forAgent: true }), sources_count: srcN };
      }),
    );
    return { status: 200, body: { items: enriched } };
  }));

  router.get("/entries/:id", (req, res, next) => requireAgent(req, res, next, false), run(false, async (pool, req) => {
    const entry = await getEntryById(pool, req.params.id!);
    if (!entry) return { status: 404, body: apiError("NOT_FOUND", "Запись не найдена.") };
    const sources = await listEntrySources(pool, entry.id);
    return {
      status: 200,
      body: { entry: serializeEntry(entry, { forAgent: true }), sources },
    };
  }));

  router.post("/entries", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    const id = await createEntryFromAgent(pool, {
      title: String(req.body?.title ?? ""),
      text: String(req.body?.text ?? ""),
      fields: req.body?.fields,
      type: String(req.body?.type ?? ""),
      departments: req.body?.departments,
      tags: req.body?.tags,
      uploadId: req.body?.upload_id ?? req.body?.from_upload,
      webSource: req.body?.web_source,
      validUntil: req.body?.valid_until,
      origin: req.body?.origin,
    });
    const entry = await getEntryById(pool, id);
    return { status: 201, body: { id, entry: entry ? serializeEntry(entry, { forAgent: true }) : null } };
  }));

  router.patch("/entries/:id", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    if (req.body?.status === "approved" || req.body?.status === "archive") {
      throw new KbValidationError("Агент не может утверждать или архивировать запись.");
    }
    await patchEntry(
      pool,
      req.params.id!,
      {
        title: req.body?.title,
        text: req.body?.text,
        fields: req.body?.fields,
        type: req.body?.type,
        departments: req.body?.departments,
        tags: req.body?.tags,
        validUntil: req.body?.valid_until,
      },
      "Библиотекарь (ИИ)",
      null,
    );
    const entry = await getEntryById(pool, req.params.id!);
    return { status: 200, body: { entry: entry ? serializeEntry(entry, { forAgent: true }) : null } };
  }));

  router.post("/entries/:id/merge", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    await mergeEntry(pool, req.params.id!, {
      uploadId: req.body?.from_upload,
      entryId: req.body?.from_entry,
    });
    const entry = await getEntryById(pool, req.params.id!);
    return { status: 200, body: { entry: entry ? serializeEntry(entry, { forAgent: true }) : null } };
  }));

  router.post("/questions", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    const id = await createQuestion(pool, {
      kind: String(req.body?.kind ?? ""),
      title: String(req.body?.title ?? ""),
      entryId: req.body?.entry_id,
      uploadId: req.body?.upload_id,
      variantA: req.body?.variant_a,
      variantB: req.body?.variant_b,
      url: req.body?.url,
      hint: req.body?.hint,
    });
    return { status: 201, body: { id } };
  }));

  router.post("/entries/:id/confirm", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    const uploadId = String(req.body?.upload_id ?? "");
    if (!uploadId) throw new KbValidationError("Укажите upload_id.");
    await confirmStaffAnswerEntry(pool, req.params.id!, uploadId);
    const entry = await getEntryById(pool, req.params.id!);
    return { status: 200, body: { entry: entry ? serializeEntry(entry, { forAgent: true }) : null } };
  }));

  router.post("/entries/:id/used", (req, res, next) => requireAgent(req, res, next, false), run(false, async (pool, req) => {
    await incrementEntryUsed(pool, req.params.id!);
    const entry = await getEntryById(pool, req.params.id!);
    return { status: 200, body: { entry: entry ? serializeEntry(entry, { forAgent: true }) : null } };
  }));

  router.get("/questions", (req, res, next) => requireAgent(req, res, next, true), run(true, async (pool, req) => {
    const state = String(req.query.state ?? "");
    const items =
      state === "decided"
        ? await listQuestions(pool, "decided", true)
        : await listQuestions(pool, state || undefined);
    return {
      status: 200,
      body: {
        items: items.map((row) => ({
          id: row.id,
          kind: row.kind,
          title: row.title,
          entry_id: row.entry_id,
          upload_id: row.upload_id,
          state: row.state,
          result: row.result,
          comment: row.comment_text,
          decided_at: row.decided_at,
        })),
      },
    };
  }));

  return router;
}