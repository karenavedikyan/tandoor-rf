import type { Pool, PoolClient } from "pg";
import { onKbDraftEntry, onKbDraftResolved, onKbQuestionCreated, onKbQuestionDecided } from "../admin-tasks/hooks";
import { isUuid } from "../tan-tracker/phone-normalize";
import { KB_LIBRARIAN_AUTHOR, KB_FILE_EXT_ALLOWED, KB_UPLOAD_MAX_BYTES } from "./config";
import { allEntryTypes } from "./constants";
import { KbError, KbValidationError } from "./errors";

type Db = Pool | PoolClient;

export type KbEntryRow = {
  id: string;
  title: string;
  body_text: string;
  fields: Record<string, unknown>;
  entry_type: string;
  departments: string[];
  tags: string[];
  status: string;
  merged_count: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  valid_until: Date | null;
  origin: string;
  used_count: number;
  last_used_at: Date | null;
};

function parseFields(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

function rowToEntry(row: Record<string, unknown>): KbEntryRow {
  return {
    id: String(row.id),
    title: String(row.title),
    body_text: String(row.body_text ?? ""),
    fields: parseFields(row.fields),
    entry_type: String(row.entry_type),
    departments: Array.isArray(row.departments) ? (row.departments as string[]) : [],
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    status: String(row.status),
    merged_count: Number(row.merged_count ?? 0),
    created_by: row.created_by ? String(row.created_by) : null,
    created_at: row.created_at as Date,
    updated_at: row.updated_at as Date,
    valid_until: row.valid_until ? (row.valid_until as Date) : null,
    origin: String(row.origin ?? "librarian"),
    used_count: Number(row.used_count ?? 0),
    last_used_at: row.last_used_at ? (row.last_used_at as Date) : null,
  };
}

export function entryIsUnconfirmed(status: string): boolean {
  return status === "draft" || status === "review";
}

export function serializeEntry(row: KbEntryRow, opts: { forAgent?: boolean } = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: row.id,
    title: row.title,
    text: row.body_text,
    fields: row.fields,
    type: row.entry_type,
    departments: row.departments,
    tags: row.tags,
    status: row.status,
    merged_count: row.merged_count,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    origin: row.origin,
    used_count: row.used_count,
    last_used_at: row.last_used_at ? row.last_used_at.toISOString() : null,
  };
  if (row.valid_until) base.valid_until = row.valid_until.toISOString().slice(0, 10);
  if (opts.forAgent || entryIsUnconfirmed(row.status)) {
    base.unconfirmed = entryIsUnconfirmed(row.status);
  }
  return base;
}

export async function listDepartments(db: Db): Promise<Array<{ code: string; title: string; order: number }>> {
  const r = await db.query<{ code: string; title: string; sort_order: number }>(
    `SELECT code, title, sort_order FROM kb_departments ORDER BY sort_order, code`,
  );
  return r.rows.map((x) => ({ code: x.code, title: x.title, order: x.sort_order }));
}

export async function departmentEntryCounts(db: Db, statusFilter: string | null): Promise<Record<string, number>> {
  let where = "";
  const params: unknown[] = [];
  if (statusFilter === "no_archive") {
    where = " WHERE status <> 'archive'";
  } else if (statusFilter) {
    where = " WHERE status = $1";
    params.push(statusFilter);
  }
  const r = await db.query<{ dept: string; n: string }>(
    `SELECT unnest(departments) AS dept, COUNT(*)::text AS n FROM kb_entries${where} GROUP BY dept`,
    params,
  );
  const out: Record<string, number> = {};
  for (const row of r.rows) out[row.dept] = Number(row.n);
  return out;
}

export async function loadMineStats(db: Db, userId: string): Promise<{
  entries_with_contribution: number;
  uploads: number;
  awaiting_answer: number;
}> {
  const r = await db.query<{
    entries: string;
    uploads: string;
    awaiting: string;
  }>(
    `SELECT
       (SELECT COUNT(DISTINCT e.id)::text FROM kb_entries e
         LEFT JOIN kb_entry_sources s ON s.entry_id = e.id
        WHERE e.created_by = $1::uuid OR s.author_user_id = $1::uuid) AS entries,
       (SELECT COUNT(*)::text FROM kb_uploads WHERE author_user_id = $1::uuid) AS uploads,
       (SELECT COUNT(*)::text FROM kb_uploads WHERE author_user_id = $1::uuid AND state = 'ask') AS awaiting`,
    [userId],
  );
  const row = r.rows[0];
  return {
    entries_with_contribution: Number(row?.entries ?? 0),
    uploads: Number(row?.uploads ?? 0),
    awaiting_answer: Number(row?.awaiting ?? 0),
  };
}

export async function listUploadsForAuthor(db: Db, userId: string, isAdmin: boolean, authorFilter?: string) {
  const params: unknown[] = [];
  let where = "1=1";
  if (isAdmin && authorFilter) {
    where = "u.author_user_id = $1::uuid";
    params.push(authorFilter);
  } else if (!isAdmin) {
    where = "u.author_user_id = $1::uuid";
    params.push(userId);
  }
  const r = await db.query(
    `SELECT u.id::text, u.kind, u.name, u.url, u.note_text, u.state, u.result_text, u.created_at, u.updated_at
       FROM kb_uploads u WHERE ${where} ORDER BY u.created_at DESC LIMIT 500`,
    params,
  );
  return r.rows;
}

const KB_EXT_MIME: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const KB_UPLOAD_INLINE_EXT = new Set(["pdf", "jpg", "jpeg", "png"]);

function uploadFileExt(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() ?? "";
}

export function kbUploadContentType(filename: string): string | null {
  const ext = uploadFileExt(filename);
  if (!KB_FILE_EXT_ALLOWED.has(ext)) return null;
  return KB_EXT_MIME[ext] ?? null;
}

export function kbUploadContentDisposition(filename: string): "inline" | "attachment" {
  const ext = uploadFileExt(filename);
  return KB_UPLOAD_INLINE_EXT.has(ext) ? "inline" : "attachment";
}

export async function loadUploadForOwnerAccess(
  db: Db,
  uploadId: string,
  userId: string,
  asAdmin: boolean,
): Promise<{ kind: string; name: string; author_user_id: string } | null> {
  if (!isUuid(uploadId)) return null;
  const r = await db.query<{ kind: string; name: string; author_user_id: string }>(
    `SELECT kind, name, author_user_id::text FROM kb_uploads WHERE id = $1::uuid`,
    [uploadId],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (!asAdmin && row.author_user_id !== userId) return null;
  return row;
}

export function assertUploadFileAllowed(filename: string, mime: string | null, size: number): void {
  if (size > KB_UPLOAD_MAX_BYTES) throw new KbValidationError("Файл больше 20 МБ.");
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (!KB_FILE_EXT_ALLOWED.has(ext)) {
    throw new KbValidationError("Аудио и видео: скоро. Пока можно загрузить Word, Excel, PDF или фото.");
  }
  if (mime && /^(audio|video)\//i.test(mime)) {
    throw new KbValidationError("Аудио и видео: скоро. Пока можно загрузить Word, Excel, PDF или фото.");
  }
}

export async function createLinkUpload(db: Db, userId: string, url: string, name: string) {
  const trimmed = url.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) throw new KbValidationError("Укажите корректную ссылку.");
  const r = await db.query<{ id: string }>(
    `INSERT INTO kb_uploads (author_user_id, kind, name, url, state) VALUES ($1::uuid, 'link', $2, $3, 'queue')
     RETURNING id::text`,
    [userId, name.trim() || trimmed, trimmed],
  );
  return r.rows[0]!.id;
}

export async function createNoteUpload(db: Db, userId: string, text: string) {
  const note = text.trim();
  if (!note) throw new KbValidationError("Введите текст заметки.");
  const r = await db.query<{ id: string }>(
    `INSERT INTO kb_uploads (author_user_id, kind, name, note_text, state) VALUES ($1::uuid, 'note', 'Заметка', $2, 'queue')
     RETURNING id::text`,
    [userId, note],
  );
  return r.rows[0]!.id;
}

export async function createFileUpload(
  db: Db,
  userId: string,
  filename: string,
  mime: string | null,
  content: Buffer,
): Promise<string> {
  assertUploadFileAllowed(filename, mime, content.length);
  const client = "connect" in db ? await (db as Pool).connect() : null;
  const work = client ?? (db as PoolClient);
  try {
    await work.query("BEGIN");
    const ins = await work.query<{ id: string }>(
      `INSERT INTO kb_uploads (author_user_id, kind, name, mime_type, byte_size, state)
       VALUES ($1::uuid, 'file', $2, $3, $4, 'queue') RETURNING id::text`,
      [userId, filename.trim(), mime, content.length],
    );
    const id = ins.rows[0]!.id;
    await work.query(`INSERT INTO kb_upload_blobs (upload_id, content) VALUES ($1::uuid, $2)`, [id, content]);
    await work.query("COMMIT");
    return id;
  } catch (e) {
    await work.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client?.release();
  }
}

export async function loadUploadBlob(db: Db, uploadId: string): Promise<Buffer | null> {
  const r = await db.query<{ content: Buffer }>(
    `SELECT content FROM kb_upload_blobs WHERE upload_id = $1::uuid`,
    [uploadId],
  );
  return r.rows[0]?.content ?? null;
}

export async function loadUploadForAgent(db: Db, uploadId: string) {
  const r = await db.query(
    `SELECT u.id::text, u.kind, u.name, u.url, u.note_text, u.mime_type, u.byte_size, u.state, u.author_user_id::text
       FROM kb_uploads u WHERE u.id = $1::uuid`,
    [uploadId],
  );
  return r.rows[0] ?? null;
}

export async function listAgentQueue(db: Db, publicOrigin: string) {
  const r = await db.query(
    `SELECT u.id::text, u.kind, u.name, u.url, u.note_text, u.mime_type, u.byte_size, u.created_at,
            u.upload_origin, u.agent_question_id
       FROM kb_uploads u
      WHERE u.state = 'queue' AND (u.blocked_by_question_id IS NULL)
      ORDER BY u.created_at ASC
      LIMIT 200`,
  );
  return r.rows.map((row) => {
    const id = String(row.id);
    const item: Record<string, unknown> = {
      id,
      kind: row.kind,
      name: row.name,
      created_at: (row.created_at as Date).toISOString(),
      origin: row.upload_origin ?? "lk",
    };
    if (row.agent_question_id) item.question_id = row.agent_question_id;
    if (row.kind === "note") item.note_text = row.note_text;
    if (row.kind === "link") item.url = row.url;
    if (row.kind === "file") {
      item.mime_type = row.mime_type;
      item.byte_size = row.byte_size;
      item.download_url = `${publicOrigin}/api/kb/agent/uploads/${id}/file`;
    }
    return item;
  });
}

export async function setUploadResult(
  db: Db,
  uploadId: string,
  state: string,
  result: string | null,
): Promise<void> {
  if (!["done", "ask", "conf", "queue", "skipped"].includes(state)) throw new KbValidationError("Недопустимый state.");
  const r = await db.query(
    `UPDATE kb_uploads SET state = $2, result_text = $3, updated_at = NOW() WHERE id = $1::uuid`,
    [uploadId, state, result],
  );
  if (!r.rowCount) throw new KbError(404, "NOT_FOUND", "Загрузка не найдена.");
}

export type EntryListFilters = {
  q?: string;
  type?: string;
  tag?: string;
  status?: string;
  department?: string;
  sourceKind?: string;
  includeArchive?: boolean;
};

export async function listEntries(db: Db, filters: EntryListFilters, limit = 500): Promise<KbEntryRow[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  let n = 0;
  const add = (sql: string, val: unknown) => {
    n += 1;
    clauses.push(sql.replace("$n", `$${n}`));
    params.push(val);
  };
  if (!filters.includeArchive && (!filters.status || filters.status === "no_archive")) {
    clauses.push("e.status <> 'archive'");
  } else if (filters.status && filters.status !== "no_archive") {
    add("e.status = $n", filters.status);
  }
  if (filters.type) add("e.entry_type = $n", filters.type);
  if (filters.department) add("$n = ANY (e.departments)", filters.department);
  if (filters.tag) add("$n = ANY (e.tags)", filters.tag);
  if (filters.q) {
    n += 1;
    const p = `%${filters.q.trim()}%`;
    clauses.push(`(e.title ILIKE $${n} OR e.body_text ILIKE $${n} OR EXISTS (
      SELECT 1 FROM unnest(e.tags) t WHERE t ILIKE $${n}
    ))`);
    params.push(p);
  }
  if (filters.sourceKind) {
    n += 1;
    clauses.push(`EXISTS (SELECT 1 FROM kb_entry_sources s WHERE s.entry_id = e.id AND s.kind = $${n})`);
    params.push(filters.sourceKind);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const r = await db.query(
    `SELECT e.* FROM kb_entries e ${where} ORDER BY e.updated_at DESC LIMIT ${Math.min(limit, 500)}`,
    params,
  );
  return r.rows.map((row) => rowToEntry(row));
}

export async function getEntryById(db: Db, id: string): Promise<KbEntryRow | null> {
  const r = await db.query(`SELECT * FROM kb_entries WHERE id = $1::uuid`, [id]);
  return r.rows[0] ? rowToEntry(r.rows[0]) : null;
}

export async function listEntrySources(db: Db, entryId: string) {
  const r = await db.query(
    `SELECT id::text, kind, name, url, author_label, author_user_id::text, upload_id::text, source_date, created_at
       FROM kb_entry_sources WHERE entry_id = $1::uuid ORDER BY created_at`,
    [entryId],
  );
  return r.rows;
}

export async function countEntrySources(db: Db, entryId: string): Promise<number> {
  const r = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM kb_entry_sources WHERE entry_id = $1::uuid`,
    [entryId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

export async function listEntryVersions(db: Db, entryId: string) {
  const r = await db.query(
    `SELECT version_n, author_label, change_summary, created_at FROM kb_entry_versions
      WHERE entry_id = $1::uuid ORDER BY version_n DESC`,
    [entryId],
  );
  return r.rows;
}

export async function listRelatedEntries(db: Db, entryId: string) {
  const r = await db.query(
    `SELECT e.id::text, e.title, e.entry_type, e.status FROM kb_entry_related r
      JOIN kb_entries e ON e.id = r.related_entry_id
     WHERE r.entry_id = $1::uuid`,
    [entryId],
  );
  return r.rows;
}

async function nextVersionN(db: Db, entryId: string): Promise<number> {
  const r = await db.query<{ n: string }>(
    `SELECT COALESCE(MAX(version_n), 0) + 1 AS n FROM kb_entry_versions WHERE entry_id = $1::uuid`,
    [entryId],
  );
  return Number(r.rows[0]?.n ?? 1);
}

export async function bumpVersion(
  db: Db,
  entryId: string,
  authorLabel: string,
  authorUserId: string | null,
  what: string,
): Promise<void> {
  const n = await nextVersionN(db, entryId);
  await db.query(
    `INSERT INTO kb_entry_versions (entry_id, version_n, author_label, author_user_id, change_summary)
     VALUES ($1::uuid, $2, $3, $4::uuid, $5)`,
    [entryId, n, authorLabel, authorUserId, what],
  );
}

function assertEntryType(type: string): void {
  if (!allEntryTypes().includes(type)) throw new KbValidationError("Недопустимый раздел записи.");
}

function parseValidUntil(raw: unknown): Date | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new KbValidationError("valid_until: дата YYYY-MM-DD.");
  return new Date(`${s}T12:00:00.000Z`);
}

export async function createEntryFromAgent(
  db: Db,
  input: {
    title: string;
    text: string;
    fields?: Record<string, unknown>;
    type: string;
    departments?: string[];
    tags?: string[];
    uploadId?: string | null;
    webSource?: { name: string; url: string } | null;
    validUntil?: string | null;
    origin?: string | null;
  },
): Promise<string> {
  assertEntryType(input.type);
  const title = input.title.trim();
  if (!title) throw new KbValidationError("Укажите название записи.");
  const client = "connect" in db ? await (db as Pool).connect() : null;
  const work = client ?? (db as PoolClient);
  try {
    await work.query("BEGIN");
    if (input.uploadId) {
      const blocked = await work.query(
        `SELECT blocked_by_question_id FROM kb_uploads WHERE id = $1::uuid FOR UPDATE`,
        [input.uploadId],
      );
      const qId = blocked.rows[0]?.blocked_by_question_id;
      if (qId) {
        const q = await work.query<{ state: string; kind: string }>(
          `SELECT state, kind FROM kb_questions WHERE id = $1::uuid`,
          [qId],
        );
        if (q.rows[0]?.kind === "private" && q.rows[0]?.state === "open") {
          throw new KbError(409, "BLOCKED", "Загрузка заблокирована до решения администратора.");
        }
      }
    }
    let entryStatus = "draft";
    let entryOrigin = input.origin === "staff_answer" ? "staff_answer" : "librarian";
    let skipDraftAdminTask = false;
    if (input.uploadId) {
      const upO = await work.query<{ upload_origin: string }>(
        `SELECT upload_origin FROM kb_uploads WHERE id = $1::uuid`,
        [input.uploadId],
      );
      if (upO.rows[0]?.upload_origin === "agent_question") {
        entryStatus = "approved";
        entryOrigin = "staff_answer";
        skipDraftAdminTask = true;
      }
    }
    const validUntil = parseValidUntil(input.validUntil);
    const ins = await work.query<{ id: string }>(
      `INSERT INTO kb_entries (title, body_text, fields, entry_type, departments, tags, status, origin, valid_until)
       VALUES ($1, $2, $3::jsonb, $4, $5::text[], $6::text[], $7, $8, $9)
       RETURNING id::text`,
      [
        title,
        input.text ?? "",
        JSON.stringify(input.fields ?? {}),
        input.type,
        input.departments ?? [],
        input.tags ?? [],
        entryStatus,
        entryOrigin,
        validUntil,
      ],
    );
    const entryId = ins.rows[0]!.id;
    await bumpVersion(work, entryId, KB_LIBRARIAN_AUTHOR, null, "Создание записи");
    if (input.uploadId) {
      const up = await work.query(
        `SELECT kind, name, url, note_text, author_user_id FROM kb_uploads WHERE id = $1::uuid`,
        [input.uploadId],
      );
      const u = up.rows[0];
      if (u) {
        const authorLabel = KB_LIBRARIAN_AUTHOR;
        const kind = u.kind === "file" ? "file" : u.kind === "link" ? "link" : "note";
        await work.query(
          `INSERT INTO kb_entry_sources (entry_id, kind, name, url, author_label, author_user_id, upload_id)
           VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, $7::uuid)`,
          [entryId, kind, u.name, u.url ?? null, authorLabel, u.author_user_id, input.uploadId],
        );
        await work.query(
          `UPDATE kb_uploads SET state = 'done', updated_at = NOW() WHERE id = $1::uuid AND state = 'queue'`,
          [input.uploadId],
        );
      }
    }
    if (input.webSource?.url) {
      await work.query(
        `INSERT INTO kb_entry_sources (entry_id, kind, name, url, author_label)
         VALUES ($1::uuid, 'web', $2, $3, $4)`,
        [entryId, input.webSource.name || input.webSource.url, input.webSource.url, KB_LIBRARIAN_AUTHOR],
      );
    }
    await work.query("COMMIT");
    if (!skipDraftAdminTask) await onKbDraftEntry(work, entryId, title);
    return entryId;
  } catch (e) {
    await work.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client?.release();
  }
}

export async function patchEntry(
  db: Db,
  entryId: string,
  patch: {
    title?: string;
    text?: string;
    fields?: Record<string, unknown>;
    type?: string;
    departments?: string[];
    tags?: string[];
    validUntil?: string | null;
  },
  authorLabel: string,
  authorUserId: string | null,
  opts: { allowStatus?: boolean; status?: string } = {},
): Promise<void> {
  const current = await getEntryById(db, entryId);
  if (!current) throw new KbError(404, "NOT_FOUND", "Запись не найдена.");
  if (patch.type) assertEntryType(patch.type);
  if (opts.status && !opts.allowStatus) throw new KbValidationError("Статус через этот API менять нельзя.");
  const sets: string[] = ["updated_at = NOW()"];
  const params: unknown[] = [entryId];
  let i = 1;
  const add = (col: string, val: unknown) => {
    i += 1;
    sets.push(`${col} = $${i}`);
    params.push(val);
  };
  if (patch.title !== undefined) add("title", patch.title.trim());
  if (patch.text !== undefined) add("body_text", patch.text);
  if (patch.fields !== undefined) add("fields", JSON.stringify(patch.fields));
  if (patch.type !== undefined) add("entry_type", patch.type);
  if (patch.departments !== undefined) add("departments", patch.departments);
  if (patch.tags !== undefined) add("tags", patch.tags);
  if (patch.validUntil !== undefined) add("valid_until", patch.validUntil ? parseValidUntil(patch.validUntil) : null);
  if (opts.allowStatus && opts.status) add("status", opts.status);
  await db.query(`UPDATE kb_entries SET ${sets.join(", ")} WHERE id = $1::uuid`, params);
  await bumpVersion(db, entryId, authorLabel, authorUserId, "Изменение записи");
}

export async function mergeEntry(
  db: Db,
  entryId: string,
  from: { uploadId?: string; entryId?: string },
): Promise<void> {
  const entry = await getEntryById(db, entryId);
  if (!entry) throw new KbError(404, "NOT_FOUND", "Запись не найдена.");
  if (from.uploadId) {
    const u = await loadUploadForAgent(db, from.uploadId);
    if (!u) throw new KbError(404, "NOT_FOUND", "Загрузка не найдена.");
    await db.query(
      `INSERT INTO kb_entry_sources (entry_id, kind, name, url, author_label, upload_id)
       SELECT $1::uuid,
              CASE kind WHEN 'file' THEN 'file' WHEN 'link' THEN 'link' ELSE 'note' END,
              name, url, $2, id::uuid
         FROM kb_uploads WHERE id = $3::uuid`,
      [entryId, KB_LIBRARIAN_AUTHOR, from.uploadId],
    );
    await db.query(`UPDATE kb_uploads SET state = 'done', updated_at = NOW() WHERE id = $1::uuid`, [from.uploadId]);
  } else if (from.entryId && from.entryId !== entryId) {
    await db.query(
      `INSERT INTO kb_entry_sources (entry_id, kind, name, url, author_label)
       SELECT $1::uuid, s.kind, s.name, s.url, s.author_label
         FROM kb_entry_sources s WHERE s.entry_id = $2::uuid`,
      [entryId, from.entryId],
    );
    await db.query(
      `INSERT INTO kb_entry_related (entry_id, related_entry_id) VALUES ($1::uuid, $2::uuid)
       ON CONFLICT DO NOTHING`,
      [entryId, from.entryId],
    );
  } else {
    throw new KbValidationError("Укажите from_upload или from_entry.");
  }
  await db.query(`UPDATE kb_entries SET merged_count = merged_count + 1, updated_at = NOW() WHERE id = $1::uuid`, [
    entryId,
  ]);
  await bumpVersion(db, entryId, KB_LIBRARIAN_AUTHOR, null, "Объединение источников");
}

export async function submitEntryForReview(db: Db, entryId: string, userId: string): Promise<void> {
  const e = await getEntryById(db, entryId);
  if (!e) throw new KbError(404, "NOT_FOUND", "Запись не найдена.");
  if (e.status !== "draft") throw new KbValidationError("Отправить на проверку можно только черновик.");
  if (e.created_by !== userId) {
    const src = await db.query(
      `SELECT 1 FROM kb_entry_sources WHERE entry_id = $1::uuid AND author_user_id = $2::uuid LIMIT 1`,
      [entryId, userId],
    );
    if (!src.rowCount) throw new KbError(403, "FORBIDDEN", "Нет прав на эту запись.");
  }
  const e2 = await getEntryById(db, entryId);
  await db.query(`UPDATE kb_entries SET status = 'review', updated_at = NOW() WHERE id = $1::uuid`, [entryId]);
  await bumpVersion(db, entryId, "Сотрудник", userId, "Отправлено на проверку");
  if (e2) await onKbDraftEntry(db, entryId, e2.title);
}

export async function approveEntry(db: Db, entryId: string, adminId: string): Promise<void> {
  const e = await getEntryById(db, entryId);
  if (!e) throw new KbError(404, "NOT_FOUND", "Запись не найдена.");
  if (e.status !== "draft" && e.status !== "review") throw new KbValidationError("Подтвердить можно черновик или запись на проверке.");
  await db.query(`UPDATE kb_entries SET status = 'approved', updated_at = NOW() WHERE id = $1::uuid`, [entryId]);
  await bumpVersion(db, entryId, "Администратор", adminId, "Подтверждено");
  await onKbDraftResolved(db, entryId);
}

export async function archiveEntry(db: Db, entryId: string, adminId: string): Promise<void> {
  const e = await getEntryById(db, entryId);
  if (!e) throw new KbError(404, "NOT_FOUND", "Запись не найдена.");
  await db.query(`UPDATE kb_entries SET status = 'archive', updated_at = NOW() WHERE id = $1::uuid`, [entryId]);
  await bumpVersion(db, entryId, "Администратор", adminId, "В архиве");
  await onKbDraftResolved(db, entryId);
}

export async function createQuestion(
  db: Db,
  input: {
    kind: string;
    title: string;
    entryId?: string | null;
    uploadId?: string | null;
    variantA: { who: string; text: string };
    variantB?: { who: string; text: string } | null;
    url?: string | null;
    hint?: string | null;
  },
): Promise<string> {
  const kinds = ["conflict", "dup", "private", "web", "stale"];
  if (!kinds.includes(input.kind)) throw new KbValidationError("Недопустимый тип вопроса.");
  const r = await db.query<{ id: string }>(
    `INSERT INTO kb_questions (kind, title, entry_id, upload_id, variant_a, variant_b, url, hint_text, state)
     VALUES ($1, $2, $3::uuid, $4::uuid, $5::jsonb, $6::jsonb, $7, $8, 'open')
     RETURNING id::text`,
    [
      input.kind,
      input.title.trim(),
      input.entryId ?? null,
      input.uploadId ?? null,
      JSON.stringify(input.variantA),
      input.variantB ? JSON.stringify(input.variantB) : null,
      input.url ?? null,
      input.hint ?? null,
    ],
  );
  const qId = r.rows[0]!.id;
  if (input.uploadId && input.kind === "private") {
    await db.query(
      `UPDATE kb_uploads SET state = 'conf', blocked_by_question_id = $2::uuid, updated_at = NOW() WHERE id = $1::uuid`,
      [input.uploadId, qId],
    );
  } else if (input.uploadId) {
    await db.query(`UPDATE kb_uploads SET state = 'conf', updated_at = NOW() WHERE id = $1::uuid`, [input.uploadId]);
  }
  await onKbQuestionCreated(db, qId);
  return qId;
}

export async function listQuestions(db: Db, state?: string, forAgentDecided?: boolean) {
  const params: unknown[] = [];
  let where = "1=1";
  if (forAgentDecided) {
    where = "state IN ('accepted', 'rejected', 'answered') AND updated_at > NOW() - INTERVAL '30 days'";
  } else if (state === "open") {
    where = "state = 'open'";
  } else if (state === "decided") {
    where = "state IN ('accepted', 'rejected', 'answered')";
  }
  const r = await db.query(
    `SELECT id::text, kind, title, entry_id::text, upload_id::text, variant_a, variant_b, url, hint_text,
            state, result, comment_text, decided_at, created_at
       FROM kb_questions WHERE ${where} ORDER BY created_at DESC LIMIT 300`,
    params,
  );
  return r.rows;
}

export async function decideQuestion(
  db: Db,
  questionId: string,
  adminId: string,
  decision: "accepted" | "rejected" | "answered",
  comment: string | null,
): Promise<Record<string, unknown>> {
  const r = await db.query(
    `SELECT * FROM kb_questions WHERE id = $1::uuid FOR UPDATE`,
    [questionId],
  );
  const row = r.rows[0];
  if (!row) throw new KbError(404, "NOT_FOUND", "Вопрос не найден.");
  if (row.state !== "open") throw new KbValidationError("Вопрос уже решён.");
  const result =
    decision === "accepted" ? "accepted" : decision === "rejected" ? "rejected" : "answered";
  await db.query(
    `UPDATE kb_questions SET state = $2, result = $2, comment_text = $3, decided_by = $4::uuid, decided_at = NOW(), updated_at = NOW()
     WHERE id = $1::uuid`,
    [questionId, result, comment, adminId],
  );
  if (row.kind === "stale" && row.entry_id && decision === "accepted") {
    await archiveEntry(db, String(row.entry_id), adminId);
  } else if (row.upload_id && row.kind === "private" && decision === "accepted") {
    await db.query(
      `UPDATE kb_uploads SET blocked_by_question_id = NULL, state = 'queue', updated_at = NOW() WHERE id = $1::uuid`,
      [row.upload_id],
    );
  } else if (row.upload_id && decision === "rejected") {
    await db.query(`UPDATE kb_uploads SET state = 'done', result_text = 'Отклонено администратором', updated_at = NOW() WHERE id = $1::uuid`, [
      row.upload_id,
    ]);
  }
  await onKbQuestionDecided(db, questionId);
  const updated = await db.query(`SELECT * FROM kb_questions WHERE id = $1::uuid`, [questionId]);
  return updated.rows[0] as Record<string, unknown>;
}

export async function countOpenQuestions(db: Db): Promise<number> {
  const r = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM kb_questions WHERE state = 'open'`);
  return Number(r.rows[0]?.n ?? 0);
}

export async function confirmStaffAnswerEntry(db: Db, entryId: string, uploadId: string): Promise<void> {
  const entry = await getEntryById(db, entryId);
  if (!entry) throw new KbError(404, "NOT_FOUND", "Запись не найдена.");
  const up = await loadUploadForAgent(db, uploadId);
  if (!up) throw new KbError(404, "NOT_FOUND", "Загрузка не найдена.");
  await db.query(
    `INSERT INTO kb_entry_sources (entry_id, kind, name, url, author_label, author_user_id, upload_id)
     SELECT $1::uuid, 'note', name, url, $2, author_user_id, id::uuid FROM kb_uploads WHERE id = $3::uuid`,
    [entryId, KB_LIBRARIAN_AUTHOR, uploadId],
  );
  await db.query(
    `UPDATE kb_uploads SET state = 'done', updated_at = NOW() WHERE id = $1::uuid`,
    [uploadId],
  );
  await bumpVersion(db, entryId, KB_LIBRARIAN_AUTHOR, null, "Ответ сотрудника совпал по смыслу, повтор не создан");
}

export async function incrementEntryUsed(db: Db, entryId: string): Promise<void> {
  const r = await db.query(
    `UPDATE kb_entries SET used_count = used_count + 1, last_used_at = NOW(), updated_at = NOW()
      WHERE id = $1::uuid AND status = 'approved'`,
    [entryId],
  );
  if (!r.rowCount) throw new KbError(404, "NOT_FOUND", "Запись не найдена или недоступна.");
}

export async function archiveExpiredKbEntries(db: Db): Promise<number> {
  const r = await db.query<{ id: string }>(
    `UPDATE kb_entries SET status = 'archive', updated_at = NOW()
      WHERE status = 'approved'
        AND valid_until IS NOT NULL
        AND valid_until < (NOW() AT TIME ZONE 'Europe/Moscow')::date
      RETURNING id::text`,
  );
  for (const row of r.rows) {
    await bumpVersion(db, row.id, KB_LIBRARIAN_AUTHOR, null, "Срок действия истёк");
  }
  return r.rowCount ?? 0;
}