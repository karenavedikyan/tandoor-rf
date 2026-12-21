import type { Pool } from "pg";
import { loadOrkConfig } from "../../ork/config";
import { adminTaskLkUrl } from "../../admin-tasks/messenger/presentation";
import type { UnifiedNotificationRow } from "../types";
import { adminTaskActId } from "../ids";

export async function listAdminTaskActItems(pool: Pool): Promise<UnifiedNotificationRow[]> {
  const origin = loadOrkConfig().publicOrigin;
  const r = await pool.query<{
    id: string;
    title: string;
    source: string;
    created_at: Date;
  }>(
    `SELECT id::text, title, source, created_at FROM admin_tasks WHERE status = 'open'
     ORDER BY created_at DESC LIMIT 100`,
  );
  return r.rows.map((row) => ({
    id: adminTaskActId(row.id),
    source: "admin_task",
    kind: "admin_task",
    title: row.title,
    subtitle: `Задача администратору · ${row.source || "—"}`,
    at: row.created_at.toISOString(),
    href: adminTaskLkUrl(origin, row.id),
    state: "act",
    done: false,
  }));
}