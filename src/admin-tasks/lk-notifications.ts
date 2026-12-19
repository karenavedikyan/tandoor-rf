import type { Pool } from "pg";
import { ADMIN_TASK_LK_EVENT } from "./constants";
import { adminTaskLkUrl } from "./messenger/presentation";
import { loadOrkConfig } from "../ork/config";

export function adminTaskIdFromLkIdempotencyKey(idempotencyKey: string): string | null {
  const m = /^admin-task:lk:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):/i.exec(
    idempotencyKey,
  );
  return m?.[1]?.toLowerCase() ?? null;
}

export async function listAdminTaskLkNotifications(
  pool: Pool,
  adminUserId: string,
  unreadOnly: boolean,
): Promise<
  Array<{
    id: string;
    title: string;
    body: string;
    taskId: string | null;
    href: string | null;
    createdAt: string;
    readAt: string | null;
  }>
> {
  const origin = loadOrkConfig().publicOrigin;
  const rows = await pool.query<{
    id: string;
    title: string;
    body: string;
    idempotency_key: string;
    created_at: Date;
    read_at: Date | null;
  }>(
    `SELECT id::text, title, body, idempotency_key, created_at, read_at
       FROM tt_lk_notifications
      WHERE user_id = $1::uuid AND event_type = $2
        ${unreadOnly ? "AND read_at IS NULL" : ""}
      ORDER BY created_at DESC
      LIMIT 50`,
    [adminUserId, ADMIN_TASK_LK_EVENT],
  );
  return rows.rows.map((r) => {
    const taskId = adminTaskIdFromLkIdempotencyKey(r.idempotency_key);
    return {
      id: r.id,
      title: r.title,
      body: r.body,
      taskId,
      href: taskId ? adminTaskLkUrl(origin, taskId) : null,
      createdAt: r.created_at.toISOString(),
      readAt: r.read_at ? r.read_at.toISOString() : null,
    };
  });
}

export async function markAdminTaskLkNotificationsRead(
  pool: Pool,
  adminUserId: string,
  ids: string[],
): Promise<void> {
  if (ids.length) {
    await pool.query(
      `UPDATE tt_lk_notifications SET read_at = NOW()
        WHERE user_id = $1::uuid AND event_type = $2 AND id = ANY($3::uuid[]) AND read_at IS NULL`,
      [adminUserId, ADMIN_TASK_LK_EVENT, ids],
    );
    return;
  }
  await pool.query(
    `UPDATE tt_lk_notifications SET read_at = NOW()
      WHERE user_id = $1::uuid AND event_type = $2 AND read_at IS NULL`,
    [adminUserId, ADMIN_TASK_LK_EVENT],
  );
}