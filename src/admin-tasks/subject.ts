import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;
import type { AdminTaskRow } from "./service";
import { loadAgentLinkStatus } from "../ork/agent-link-status";
import { isUuidDedupeKey } from "./keys";

export async function enrichAdminTasksWithSubjects(pool: Db, rows: AdminTaskRow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!rows.length) return out;

  const kbQuestionKeys = rows.filter((r) => r.kind === "kb_question" && isUuidDedupeKey(r.dedupe_key)).map((r) => r.dedupe_key);
  const kbDraftKeys = rows.filter((r) => r.kind === "kb_draft" && isUuidDedupeKey(r.dedupe_key)).map((r) => r.dedupe_key);
  const accessKeys = rows.filter((r) => r.kind === "access_invite" && isUuidDedupeKey(r.dedupe_key)).map((r) => r.dedupe_key);
  const reviewTaskIds = rows
    .filter((r) => r.kind === "ork_review")
    .map((r) => Number(r.dedupe_key))
    .filter((n) => Number.isFinite(n));
  const overdueIds = rows.filter((r) => r.kind === "ork_overdue").map((r) => r.dedupe_key);
  const orkQuestionIds = rows.filter((r) => r.kind === "ork_question").map((r) => r.dedupe_key);

  const qTitles = new Map<string, string>();
  if (kbQuestionKeys.length) {
    const r = await pool.query<{ id: string; title: string }>(
      `SELECT id::text, title FROM kb_questions WHERE id = ANY($1::uuid[])`,
      [kbQuestionKeys],
    );
    for (const row of r.rows) qTitles.set(row.id, row.title?.trim() || "");
  }

  const draftTitles = new Map<string, string>();
  if (kbDraftKeys.length) {
    const r = await pool.query<{ id: string; title: string }>(
      `SELECT id::text, title FROM kb_entries WHERE id = ANY($1::uuid[])`,
      [kbDraftKeys],
    );
    for (const row of r.rows) draftTitles.set(row.id, row.title?.trim() || "");
  }

  const reviewTitles = new Map<string, string>();
  if (reviewTaskIds.length) {
    const r = await pool.query<{ b24_task_id: string; title: string }>(
      `SELECT b24_task_id::text, title FROM ork_b24_review_queue WHERE b24_task_id = ANY($1::bigint[])`,
      [reviewTaskIds],
    );
    for (const row of r.rows) reviewTitles.set(row.b24_task_id, row.title?.trim() || "");
  }

  const claimNos = new Map<string, string>();
  if (overdueIds.length) {
    const r = await pool.query<{ id: string; claim_no: string }>(
      `SELECT a.id, c.claim_no FROM ork_approvals a JOIN ork_claims c ON c.id = a.claim_id WHERE a.id = ANY($1::text[])`,
      [overdueIds],
    );
    for (const row of r.rows) claimNos.set(row.id, row.claim_no);
  }
  const questionClaimNos = new Map<string, string>();
  if (orkQuestionIds.length) {
    const r = await pool.query<{ id: string; claim_no: string }>(
      `SELECT q.id, c.claim_no FROM ork_agent_questions q JOIN ork_claims c ON c.id = q.claim_id WHERE q.id = ANY($1::text[])`,
      [orkQuestionIds],
    );
    for (const row of r.rows) questionClaimNos.set(row.id, row.claim_no);
  }

  const accessNames = new Map<string, string>();
  if (accessKeys.length) {
    const r = await pool.query<{ id: string; full_name: string; email: string }>(
      `SELECT id::text, full_name, email FROM users WHERE id = ANY($1::uuid[])`,
      [accessKeys],
    );
    for (const row of r.rows) {
      accessNames.set(row.id, row.full_name?.trim() || row.email || "");
    }
  }

  let deliverySubject: string | null = null;
  if (rows.some((r) => r.kind === "ork_delivery")) {
    const link = await loadAgentLinkStatus(pool as Pool);
    deliverySubject = link.healthy ? "Доставка событий агентам в норме" : link.title;
  }

  for (const row of rows) {
    switch (row.kind) {
      case "kb_question":
        out.set(row.id, qTitles.get(row.dedupe_key) || row.title);
        break;
      case "kb_draft":
        out.set(row.id, draftTitles.get(row.dedupe_key) || row.title);
        break;
      case "ork_review":
        out.set(row.id, reviewTitles.get(row.dedupe_key) || row.title);
        break;
      case "ork_delivery":
        out.set(row.id, deliverySubject || row.title);
        break;
      case "ork_overdue": {
        const no = claimNos.get(row.dedupe_key);
        out.set(row.id, no ? `Рекламация №${no}` : row.title);
        break;
      }
      case "ork_question": {
        const no = questionClaimNos.get(row.dedupe_key);
        out.set(row.id, no ? `Рекламация №${no}` : row.title);
        break;
      }
      case "access_invite":
        out.set(row.id, accessNames.get(row.dedupe_key) || row.title);
        break;
      default:
        out.set(row.id, row.title);
    }
  }
  return out;
}