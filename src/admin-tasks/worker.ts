import type { Pool, PoolClient } from "pg";
import { ADMIN_TASK_MAX_REMINDERS, ADMIN_TASK_REMINDER_INTERVAL_MS } from "./constants";
import { tryAutoResolveAdminTask } from "./auto-resolve";
import { syncOpenAdminTasksFromSources } from "./sync-open";
import { sendAdminTaskReminder, type AdminTaskRow } from "./service";

let clockOverride: (() => Date) | undefined;

export function setAdminTaskClockForTests(fn: (() => Date) | undefined): void {
  clockOverride = fn;
}

async function now(pool: Pool): Promise<Date> {
  if (clockOverride) return clockOverride();
  const r = await pool.query<{ now: Date }>("SELECT NOW() AS now");
  return r.rows[0]!.now;
}

function mapRow(row: Record<string, unknown>): AdminTaskRow {
  return {
    id: String(row.id),
    kind: String(row.kind) as AdminTaskRow["kind"],
    dedupe_key: String(row.dedupe_key),
    source: String(row.source) as AdminTaskRow["source"],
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

export type AdminTaskWorkerStats = { resolved: number; reminders: number };

async function processOpenTasks(client: PoolClient, nowAt: Date): Promise<AdminTaskWorkerStats> {
  const stats: AdminTaskWorkerStats = { resolved: 0, reminders: 0 };
  const open = await client.query(
    `SELECT id::text, kind, dedupe_key, source, title, todo, path, status, created_at, done_at, last_notified_at, notify_count
       FROM admin_tasks WHERE status = 'open' ORDER BY created_at`,
  );

  for (const raw of open.rows) {
    const row = mapRow(raw as Record<string, unknown>);
    if (await tryAutoResolveAdminTask(client, row)) {
      stats.resolved += 1;
      continue;
    }
    if (row.notify_count >= ADMIN_TASK_MAX_REMINDERS) continue;
    const last = row.last_notified_at;
    if (!last) continue;
    if (nowAt.getTime() - last.getTime() < ADMIN_TASK_REMINDER_INTERVAL_MS) continue;
    await sendAdminTaskReminder(client, row, String(row.notify_count + 1));
    stats.reminders += 1;
  }
  return stats;
}

export async function runAdminTasksWorkerOnce(pool: Pool): Promise<AdminTaskWorkerStats> {
  const nowAt = await now(pool);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await syncOpenAdminTasksFromSources(client);
    const stats = await processOpenTasks(client, nowAt);
    await client.query("COMMIT");
    return stats;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export function startAdminTasksWorker(pool: Pool, intervalMs = 3_600_000): { stop: () => void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runAdminTasksWorkerOnce(pool)
      .catch(() => console.error("Admin tasks worker: tick failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}