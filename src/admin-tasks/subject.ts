import type { Pool } from "pg";
import type { AdminTaskRow } from "./service";
import { loadAgentLinkStatus } from "../ork/agent-link-status";
import { isUuidDedupeKey } from "./keys";

export async function adminTaskSubjectForRow(pool: Pool, row: AdminTaskRow): Promise<string> {
  switch (row.kind) {
    case "kb_question": {
      if (!isUuidDedupeKey(row.dedupe_key)) return row.title;
      const r = await pool.query<{ title: string }>(`SELECT title FROM kb_questions WHERE id = $1::uuid`, [row.dedupe_key]);
      return r.rows[0]?.title?.trim() || row.title;
    }
    case "kb_draft": {
      if (!isUuidDedupeKey(row.dedupe_key)) return row.title;
      const r = await pool.query<{ title: string }>(`SELECT title FROM kb_entries WHERE id = $1::uuid`, [row.dedupe_key]);
      return r.rows[0]?.title?.trim() || row.title;
    }
    case "ork_review": {
      const taskId = Number(row.dedupe_key);
      if (!Number.isFinite(taskId)) return row.title;
      const r = await pool.query<{ title: string }>(
        `SELECT title FROM ork_b24_review_queue WHERE b24_task_id = $1`,
        [taskId],
      );
      return r.rows[0]?.title?.trim() || row.title;
    }
    case "ork_delivery": {
      const link = await loadAgentLinkStatus(pool);
      if (link.healthy) return "Доставка событий агентам в норме";
      return link.title;
    }
    case "ork_overdue": {
      const r = await pool.query<{ claim_no: string }>(
        `SELECT c.claim_no FROM ork_approvals a JOIN ork_claims c ON c.id = a.claim_id WHERE a.id = $1`,
        [row.dedupe_key],
      );
      const no = r.rows[0]?.claim_no;
      return no ? `Рекламация №${no}` : row.title;
    }
    case "access_invite": {
      if (!isUuidDedupeKey(row.dedupe_key)) return row.title;
      const r = await pool.query<{ full_name: string; email: string }>(
        `SELECT full_name, email FROM users WHERE id = $1::uuid`,
        [row.dedupe_key],
      );
      const u = r.rows[0];
      if (!u) return row.title;
      const name = u.full_name?.trim();
      return name || u.email || row.title;
    }
    default:
      return row.title;
  }
}

export async function enrichAdminTasksWithSubjects(
  pool: Pool,
  rows: AdminTaskRow[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all(
    rows.map(async (row) => {
      out.set(row.id, await adminTaskSubjectForRow(pool, row));
    }),
  );
  return out;
}