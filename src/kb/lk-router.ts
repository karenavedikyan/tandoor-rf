import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { attachAccessContext, blockPreviewWrites, type AccessRequest } from "../access/middleware";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireAuth } from "../middleware/auth";
import { csrfProtection } from "../middleware/csrf";
import { requireDatabaseReady } from "../middleware/database";
import { apiError } from "../shared/errors";
import { KbError, KbValidationError } from "./errors";
import {
  approveEntry,
  archiveEntry,
  countEntrySources,
  countOpenQuestions,
  createFileUpload,
  createLinkUpload,
  createNoteUpload,
  decideQuestion,
  departmentEntryCounts,
  getEntryById,
  listDepartments,
  listEntrySources,
  listEntryVersions,
  listEntries,
  listQuestions,
  listRelatedEntries,
  kbUploadContentDisposition,
  kbUploadContentType,
  listUploadsForAuthor,
  loadMineStats,
  loadUploadBlob,
  loadUploadForOwnerAccess,
  patchEntry,
  serializeEntry,
  submitEntryForReview,
} from "./service";
import { contentDispositionFilename } from "../tan-tracker/attachments";
import { isUuid } from "../tan-tracker/phone-normalize";
import { notifyKbAgent } from "./webhook";
import { KB_ENTRY_TYPE_LABELS } from "./constants";

function fail(res: Response, status: number, code: string, message: string): void {
  setNoStore(res);
  res.status(status).json(apiError(code, message));
}

function isAdmin(req: AccessRequest): boolean {
  return req.authUser?.role === "admin";
}

function requireKbAdminRead(req: AccessRequest): void {
  if (!isAdmin(req)) {
    throw new KbError(403, "FORBIDDEN", "Раздел только для администратора.");
  }
}

function run(handler: (pool: Pool, req: AccessRequest) => Promise<{ status: number; body: unknown }>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const pool = getPool();
      if (!pool) return fail(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      try {
        const { status, body } = await handler(pool, req as AccessRequest);
        setNoStore(res);
        res.status(status).json(body);
      } catch (error) {
        if (error instanceof KbValidationError) return fail(res, 422, "VALIDATION_ERROR", error.message);
        if (error instanceof KbError) return fail(res, error.status, error.code, error.message);
        next(error);
      }
    })().catch(next);
  };
}

export function createKbLkRouter(): express.Router {
  const router = express.Router();
  router.use(requireDatabaseReady, requireAuth, attachAccessContext, blockPreviewWrites);

  router.get(
    "/me",
    run(async (pool, req) => {
      const userId = req.authUser!.id;
      const stats = await loadMineStats(pool, userId);
      const openQuestions = isAdmin(req) ? await countOpenQuestions(pool) : 0;
      return {
        status: 200,
        body: {
          stats,
          openQuestions,
          isAdmin: isAdmin(req),
          typeLabels: KB_ENTRY_TYPE_LABELS,
        },
      };
    }),
  );

  router.get(
    "/departments",
    run(async (pool, req) => {
      requireKbAdminRead(req);
      const deps = await listDepartments(pool);
      const counts = await departmentEntryCounts(pool, "no_archive");
      return {
        status: 200,
        body: {
          items: deps.map((d) => ({ ...d, entry_count: counts[d.code] ?? 0 })),
        },
      };
    }),
  );

  router.get(
    "/mine/uploads",
    run(async (pool, req) => {
      const rows = await listUploadsForAuthor(pool, req.authUser!.id, isAdmin(req));
      const items = isAdmin(req)
        ? rows
        : rows.map((row) => {
            const { result_text: _omit, ...rest } = row as typeof row & { result_text?: string | null };
            return rest;
          });
      return { status: 200, body: { items } };
    }),
  );

  router.post(
    "/mine/uploads/link",
    csrfProtection,
    run(async (pool, req) => {
      const url = String(req.body?.url ?? "");
      const name = String(req.body?.name ?? "");
      const id = await createLinkUpload(pool, req.authUser!.id, url, name);
      notifyKbAgent("upload_created", { upload_id: id });
      return { status: 201, body: { id, message: "Добавлено в очередь Библиотекаря." } };
    }),
  );

  router.post(
    "/mine/uploads/note",
    csrfProtection,
    run(async (pool, req) => {
      const text = String(req.body?.text ?? "");
      const id = await createNoteUpload(pool, req.authUser!.id, text);
      notifyKbAgent("upload_created", { upload_id: id });
      return { status: 201, body: { id, message: "Добавлено в очередь Библиотекаря." } };
    }),
  );

  router.get("/mine/uploads/:id/file", (req, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) return fail(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
      const accessReq = req as AccessRequest;
      const userId = accessReq.authUser?.id;
      if (!userId) return fail(res, 401, "UNAUTHORIZED", "Требуется вход.");
      const uploadId = String(req.params.id ?? "");
      if (!isUuid(uploadId)) return fail(res, 404, "NOT_FOUND", "Не найдено.");
      const upload = await loadUploadForOwnerAccess(pool, uploadId, userId, isAdmin(accessReq));
      if (!upload || upload.kind !== "file") return fail(res, 404, "NOT_FOUND", "Не найдено.");
      const contentType = kbUploadContentType(String(upload.name));
      if (!contentType) return fail(res, 404, "NOT_FOUND", "Не найдено.");
      const buf = await loadUploadBlob(pool, uploadId);
      if (!buf) return fail(res, 404, "NOT_FOUND", "Не найдено.");
      const disposition = kbUploadContentDisposition(String(upload.name));
      setNoStore(res);
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Content-Type", contentType);
      res.set("Content-Disposition", contentDispositionFilename(String(upload.name), disposition));
      res.status(200).send(buf);
    })().catch(next);
  });

  router.get(
    "/entries",
    run(async (pool, req) => {
      requireKbAdminRead(req);
      const q = req.query;
      const items = await listEntries(pool, {
        q: typeof q.q === "string" ? q.q : undefined,
        type: typeof q.type === "string" ? q.type : undefined,
        tag: typeof q.tag === "string" ? q.tag : undefined,
        status: typeof q.status === "string" ? q.status : "no_archive",
        department: typeof q.department === "string" ? q.department : undefined,
        sourceKind: typeof q.source === "string" ? q.source : undefined,
        includeArchive: q.status === "archive",
      });
      const enriched = await Promise.all(
        items.map(async (e) => {
          const srcN = await countEntrySources(pool, e.id);
          return { ...serializeEntry(e), sources_count: srcN };
        }),
      );
      return { status: 200, body: { items: enriched } };
    }),
  );

  router.get(
    "/entries/:id",
    run(async (pool, req) => {
      requireKbAdminRead(req);
      const entry = await getEntryById(pool, req.params.id!);
      if (!entry) return { status: 404, body: apiError("NOT_FOUND", "Запись не найдена.") };
      const sources = await listEntrySources(pool, entry.id);
      const versions = await listEntryVersions(pool, entry.id);
      const related = await listRelatedEntries(pool, entry.id);
      return {
        status: 200,
        body: {
          entry: serializeEntry(entry),
          sources,
          versions,
          related,
          permissions: {
            canApprove: isAdmin(req),
            canArchive: isAdmin(req),
            canEdit: isAdmin(req),
            canSubmitReview:
              !isAdmin(req) && entry.status === "draft",
          },
        },
      };
    }),
  );

  router.patch(
    "/entries/:id",
    csrfProtection,
    run(async (pool, req) => {
      if (!isAdmin(req)) throw new KbError(403, "FORBIDDEN", "Только администратор может править запись.");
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
        "Администратор",
        req.authUser!.id,
      );
      const entry = await getEntryById(pool, req.params.id!);
      return { status: 200, body: { entry: entry ? serializeEntry(entry) : null } };
    }),
  );

  router.post(
    "/entries/:id/submit-review",
    csrfProtection,
    run(async (pool, req) => {
      await submitEntryForReview(pool, req.params.id!, req.authUser!.id);
      return { status: 200, body: { ok: true } };
    }),
  );

  router.post(
    "/entries/:id/approve",
    csrfProtection,
    run(async (pool, req) => {
      if (!isAdmin(req)) throw new KbError(403, "FORBIDDEN", "Подтверждать может только администратор.");
      await approveEntry(pool, req.params.id!, req.authUser!.id);
      return { status: 200, body: { ok: true } };
    }),
  );

  router.post(
    "/entries/:id/archive",
    csrfProtection,
    run(async (pool, req) => {
      if (!isAdmin(req)) throw new KbError(403, "FORBIDDEN", "Архивировать может только администратор.");
      await archiveEntry(pool, req.params.id!, req.authUser!.id);
      return { status: 200, body: { ok: true } };
    }),
  );

  router.get(
    "/review/questions",
    run(async (pool, req) => {
      if (!isAdmin(req)) throw new KbError(403, "FORBIDDEN", "Раздел только для администратора.");
      const open = await listQuestions(pool, "open");
      const decided = await listQuestions(pool, "decided");
      return {
        status: 200,
        body: {
          open,
          decided,
          counts: { open: open.length, decided: decided.length },
        },
      };
    }),
  );

  router.post(
    "/review/questions/:id/decide",
    csrfProtection,
    run(async (pool, req) => {
      if (!isAdmin(req)) throw new KbError(403, "FORBIDDEN", "Раздел только для администратора.");
      const decision = String(req.body?.decision ?? "") as "accepted" | "rejected" | "answered";
      if (!["accepted", "rejected", "answered"].includes(decision)) {
        throw new KbValidationError("Укажите decision: accepted, rejected или answered.");
      }
      const comment = typeof req.body?.comment === "string" ? req.body.comment : null;
      const row = await decideQuestion(pool, req.params.id!, req.authUser!.id, decision, comment);
      notifyKbAgent("question_decided", {
        question_id: req.params.id,
        state: row.state,
        result: row.result,
        comment: row.comment_text,
        decided_at: row.decided_at,
      });
      return { status: 200, body: { question: row } };
    }),
  );

  return router;
}

export async function kbFileUploadHandler(req: Request, res: Response): Promise<void> {
  const pool = getPool();
  if (!pool) {
    fail(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
    return;
  }
  try {
    const userId = (req as AccessRequest).authUser?.id;
    if (!userId) {
      fail(res, 401, "UNAUTHORIZED", "Требуется вход.");
      return;
    }
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    const filename = decodeURIComponent(String(req.header("x-filename") ?? "file"));
    const mime = req.header("content-type") ?? null;
    const id = await createFileUpload(pool, userId, filename, mime, buf);
    notifyKbAgent("upload_created", { upload_id: id });
    setNoStore(res);
    res.status(201).json({ id, message: "Добавлено в очередь Библиотекаря." });
  } catch (error) {
    if (error instanceof KbValidationError) fail(res, 422, "VALIDATION_ERROR", error.message);
    else if (error instanceof KbError) fail(res, error.status, error.code, error.message);
    else {
      setNoStore(res);
      res.status(500).json(apiError("SERVICE_UNAVAILABLE", "Ошибка загрузки."));
    }
  }
}