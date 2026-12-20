import type { PoolClient } from "pg";
import { isUuidDedupeKey } from "./keys";
import type { AdminTaskRow } from "./service";
import { resolveAdminTask } from "./service";

export async function shouldResolveAdminTask(client: PoolClient, row: AdminTaskRow): Promise<boolean> {
  switch (row.kind) {
    case "kb_question": {
      if (!isUuidDedupeKey(row.dedupe_key)) return false;
      const r = await client.query<{ state: string }>(
        `SELECT state FROM kb_questions WHERE id = $1::uuid`,
        [row.dedupe_key],
      );
      const state = r.rows[0]?.state;
      return !state || state !== "open";
    }
    case "kb_draft": {
      if (!isUuidDedupeKey(row.dedupe_key)) return false;
      const r = await client.query<{ status: string }>(
        `SELECT status FROM kb_entries WHERE id = $1::uuid`,
        [row.dedupe_key],
      );
      const status = r.rows[0]?.status;
      return !status || (status !== "draft" && status !== "review");
    }
    case "ork_review": {
      const taskId = Number(row.dedupe_key);
      if (!Number.isFinite(taskId)) return false;
      const claim = await client.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
      if ((claim.rowCount ?? 0) > 0) return true;
      const resolved = await client.query(
        `SELECT resolved_at FROM ork_b24_review_queue WHERE b24_task_id = $1`,
        [taskId],
      );
      return resolved.rows[0]?.resolved_at != null;
    }
    case "ork_delivery": {
      const failed = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox WHERE status = 'failed'`,
      );
      return Number(failed.rows[0]?.n ?? 0) === 0;
    }
    case "ork_overdue": {
      const r = await client.query<{ status: string; overdue_webhook_at: Date | null }>(
        `SELECT status, overdue_webhook_at FROM ork_approvals WHERE id = $1`,
        [row.dedupe_key],
      );
      const row0 = r.rows[0];
      if (!row0) return true;
      if (row0.status !== "pending") return true;
      return row0.overdue_webhook_at == null;
    }
    case "ork_question": {
      const r = await client.query<{ status: string }>(
        `SELECT status FROM ork_agent_questions WHERE id = $1`,
        [row.dedupe_key],
      );
      const st = r.rows[0]?.status;
      return !st || st !== "open";
    }
    case "access_invite": {
      if (!isUuidDedupeKey(row.dedupe_key)) return false;
      const r = await client.query<{ status: string }>(
        `SELECT status FROM users WHERE id = $1::uuid`,
        [row.dedupe_key],
      );
      return !r.rows[0] || r.rows[0].status !== "invited";
    }
    default:
      return false;
  }
}

export async function tryAutoResolveAdminTask(client: PoolClient, row: AdminTaskRow): Promise<boolean> {
  if (!(await shouldResolveAdminTask(client, row))) return false;
  return resolveAdminTask(client, row.kind, row.dedupe_key);
}