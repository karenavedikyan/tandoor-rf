import type { Pool, PoolClient } from "pg";
import { ADMIN_TASK_DONE_VISIBLE_DAYS, type AdminTaskKind, type AdminTaskSource } from "./constants";
import { notifyAdminsAboutTask } from "./notify";
import { editAdminTaskMessengerDeliveries } from "./messenger/edit-deliveries";

type Db = Pool | PoolClient;

function isPoolClient(db: Db): db is PoolClient {
  return typeof (db as PoolClient).release === "function";
}

async function withClient<T>(db: Db, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (isPoolClient(db)) return fn(db);
  const client = await db.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export type AdminTaskRow = {
  id: string;
  kind: AdminTaskKind;
  dedupe_key: string;
  source: AdminTaskSource;
  title: string;
  todo: string;
  path: string;
  status: "open" | "done";
  created_at: Date;
  done_at: Date | null;
  last_notified_at: Date | null;
  notify_count: number;
  result_text: string | null;
  done_by: string | null;
  done_channel: string | null;
};

function rowFromRecord(row: Record<string, unknown>): AdminTaskRow {
  return {
    id: String(row.id),
    kind: String(row.kind) as AdminTaskKind,
    dedupe_key: String(row.dedupe_key),
    source: String(row.source) as AdminTaskSource,
    title: String(row.title),
    todo: String(row.todo),
    path: String(row.path),
    status: row.status === "done" ? "done" : "open",
    created_at: row.created_at as Date,
    done_at: (row.done_at as Date | null) ?? null,
    last_notified_at: (row.last_notified_at as Date | null) ?? null,
    notify_count: Number(row.notify_count ?? 0),
    result_text: row.result_text != null ? String(row.result_text) : null,
    done_by: row.done_by ? String(row.done_by) : null,
    done_channel: row.done_channel != null ? String(row.done_channel) : null,
  };
}

export function serializeAdminTask(
  row: AdminTaskRow,
  opts?: { subject?: string; resolutionLine?: string; doneByName?: string | null },
): Record<string, unknown> {
  const subject = opts?.subject ?? row.title;
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    title: row.title,
    subject,
    todo: row.todo,
    path: row.path,
    status: row.status,
    created_at: row.created_at.toISOString(),
    done_at: row.done_at ? row.done_at.toISOString() : null,
    result_text: row.result_text,
    done_by_name: opts?.doneByName ?? null,
    resolution_line: opts?.resolutionLine ?? null,
  };
}

export async function openAdminTask(
  db: Db,
  kind: AdminTaskKind,
  dedupeKey: string,
  title: string,
  todo: string,
  path: string,
  source: AdminTaskSource,
): Promise<string | null> {
  return withClient(db, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO admin_tasks (kind, dedupe_key, source, title, todo, path, status, last_notified_at)
       SELECT $1, $2, $3, $4, $5, $6, 'open', NOW()
        WHERE NOT EXISTS (
          SELECT 1 FROM admin_tasks WHERE kind = $1 AND dedupe_key = $2 AND status = 'open'
        )
       RETURNING id::text`,
      [kind, dedupeKey, source, title.trim(), todo.trim(), path.trim()],
    );
    const id = inserted.rows[0]?.id;
    if (!id) return null;
    await notifyAdminsAboutTask(client, {
      taskId: id,
      kind,
      title,
      todo,
      path,
      deliveryKey: `${kind}:${dedupeKey}:create`,
    });
    return id;
  });
}

export async function resolveAdminTask(db: Db, kind: AdminTaskKind, dedupeKey: string): Promise<boolean> {
  return withClient(db, async (client) => {
    const r = await client.query(
      `UPDATE admin_tasks SET status = 'done', done_at = NOW()
        WHERE kind = $1 AND dedupe_key = $2 AND status = 'open'`,
      [kind, dedupeKey],
    );
    return (r.rowCount ?? 0) > 0;
  });
}

export async function markAdminTaskDoneById(db: Db, taskId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE admin_tasks SET status = 'done', done_at = NOW()
      WHERE id = $1::uuid AND status = 'open'`,
    [taskId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function listAdminTasks(db: Db): Promise<{ open: AdminTaskRow[]; done: AdminTaskRow[] }> {
  const r = await db.query(
    `SELECT id::text, kind, dedupe_key, source, title, todo, path, status, created_at, done_at, last_notified_at, notify_count,
            result_text, done_by::text, done_channel
       FROM admin_tasks
      WHERE status = 'open'
      ORDER BY created_at DESC
      LIMIT 200`,
  );
  const done = await db.query(
    `SELECT id::text, kind, dedupe_key, source, title, todo, path, status, created_at, done_at, last_notified_at, notify_count,
            result_text, done_by::text, done_channel
       FROM admin_tasks
      WHERE status = 'done'
        AND done_at IS NOT NULL
        AND done_at >= NOW() - ($1::int * INTERVAL '1 day')
      ORDER BY done_at DESC NULLS LAST, created_at DESC
      LIMIT 200`,
    [ADMIN_TASK_DONE_VISIBLE_DAYS],
  );
  return {
    open: r.rows.map((row) => rowFromRecord(row as Record<string, unknown>)),
    done: done.rows.map((row) => rowFromRecord(row as Record<string, unknown>)),
  };
}

export async function getAdminTaskById(db: Db, taskId: string): Promise<AdminTaskRow | null> {
  const r = await db.query(
    `SELECT id::text, kind, dedupe_key, source, title, todo, path, status, created_at, done_at, last_notified_at, notify_count,
            result_text, done_by::text, done_channel
       FROM admin_tasks WHERE id = $1::uuid`,
    [taskId],
  );
  const row = r.rows[0];
  return row ? rowFromRecord(row as Record<string, unknown>) : null;
}

export async function applyAdminTaskOutcome(
  db: Db,
  taskId: string,
  opts: { resultText: string; close: boolean; doneBy: string; doneChannel: string },
): Promise<void> {
  if (opts.close) {
    await db.query(
      `UPDATE admin_tasks
          SET status = 'done', done_at = COALESCE(done_at, NOW()), result_text = $2, done_by = $3::uuid, done_channel = $4
        WHERE id = $1::uuid`,
      [taskId, opts.resultText, opts.doneBy, opts.doneChannel],
    );
    await editAdminTaskMessengerDeliveries(db, taskId, `Решено: ${opts.resultText}`);
    return;
  }
  await db.query(
    `UPDATE admin_tasks SET result_text = $2, done_by = $3::uuid, done_channel = $4 WHERE id = $1::uuid AND status = 'open'`,
    [taskId, opts.resultText, opts.doneBy, opts.doneChannel],
  );
}

export async function sendAdminTaskReminder(client: PoolClient, row: AdminTaskRow, deliverySuffix: string): Promise<void> {
  await notifyAdminsAboutTask(client, {
    taskId: row.id,
    kind: row.kind,
    title: row.title,
    todo: row.todo,
    path: row.path,
    deliveryKey: `${row.kind}:${row.dedupe_key}:reminder:${deliverySuffix}`,
  });
  await client.query(
    `UPDATE admin_tasks SET last_notified_at = NOW(), notify_count = notify_count + 1 WHERE id = $1::uuid`,
    [row.id],
  );
}