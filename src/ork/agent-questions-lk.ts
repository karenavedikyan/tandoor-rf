import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { canEditOrkClaimSettings } from "./access";
import {
  ORK_QUESTION_ESCALATE_MINUTES,
  ORK_QUESTION_REMIND_MINUTES,
} from "./agent-questions/constants";
import { addWorkMinutes } from "./agent-questions-work-deadline";
import { canReassignAgentQuestion, resolveQuestionActor } from "./agent-questions";
import type { AgentQuestionOption } from "./validate";
import type { OpenQuestionSnap } from "./claim-agent-work";
import { ORK_ROLE_LABELS } from "./format";
import { resolveOrkAgentTitle } from "./stage-catalog";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";
import { loadUserWorkSettings } from "./work-settings";

type Db = Pool | PoolClient;

export type AgentQuestionKbState =
  | { status: "none" }
  | { status: "pending" }
  | { status: "saved"; entry_id: string; title: string }
  | { status: "confirmed"; entry_id: string; title: string }
  | { status: "skipped" };

export async function resolveAgentQuestionKbState(db: Db, question: {
  remember: boolean;
  kb_upload_id: string | null;
  status: string;
}): Promise<AgentQuestionKbState> {
  if (!question.remember || question.status !== "answered") return { status: "none" };
  if (!question.kb_upload_id) return { status: "none" };
  const up = await db.query<{ state: string }>(
    `SELECT state FROM kb_uploads WHERE id = $1::uuid`,
    [question.kb_upload_id],
  );
  const u = up.rows[0];
  if (!u) return { status: "pending" };
  if (u.state === "queue" || u.state === "ask" || u.state === "conf") return { status: "pending" };
  if (u.state === "skipped") return { status: "skipped" };
  const src = await db.query<{ entry_id: string; title: string }>(
    `SELECT s.entry_id::text, e.title FROM kb_entry_sources s
      JOIN kb_entries e ON e.id = s.entry_id
     WHERE s.upload_id = $1::uuid ORDER BY s.created_at DESC LIMIT 1`,
    [question.kb_upload_id],
  );
  const entryId = src.rows[0]?.entry_id;
  if (!entryId) return u.state === "done" ? { status: "pending" } : { status: "pending" };
  const title = src.rows[0]?.title ?? "Запись";
  const confirmNote = await db.query(
    `SELECT 1 FROM kb_entry_versions WHERE entry_id = $1::uuid AND change_summary LIKE '%повтор не создан%' LIMIT 1`,
    [entryId],
  );
  if (confirmNote.rowCount) return { status: "confirmed", entry_id: entryId, title };
  return { status: "saved", entry_id: entryId, title };
}

async function questionTiming(db: Db, q: {
  created_at: Date;
  reminded_at: Date | null;
  escalated_at: Date | null;
  addressee_user_id: string;
  test_mode: boolean;
}) {
  const settings = await loadUserWorkSettings(db, q.addressee_user_id);
  const remindAt = addWorkMinutes(q.created_at, ORK_QUESTION_REMIND_MINUTES, settings.workStart, settings.workEnd);
  const escalateAt = addWorkMinutes(q.created_at, ORK_QUESTION_ESCALATE_MINUTES, settings.workStart, settings.workEnd);
  return { remind_at: remindAt.toISOString(), escalate_at: escalateAt.toISOString(), reminded_at: q.reminded_at, escalated_at: q.escalated_at };
}

export type ClaimChatQuestionForLk = {
  id: string;
  kind: "decision" | "client_text";
  agent_title: string;
  question: string;
  options: Array<{ key: string; label: string | null }>;
  status: "open" | "answered";
  addressee_name: string;
  can_answer: boolean;
  answer_text: string | null;
  answered_by: string | null;
  created_at: string;
  answered_at: string | null;
};

function claimAllowsAgentQuestionAnswer(claim: {
  closed_at: Date | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  manual_by: string | null;
}): boolean {
  return !claim.manual_by && !claim.closed_at && !claim.archived_at && !claim.deleted_at;
}

export async function listClaimChatQuestions(
  db: Db,
  claimId: string,
  actor: OrkActor,
  claim: {
    closed_at: Date | null;
    archived_at: Date | null;
    deleted_at: Date | null;
    manual_by: string | null;
  },
): Promise<ClaimChatQuestionForLk[]> {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const r = await db.query<{
    id: string;
    kind: "decision" | "client_text";
    question: string;
    options: AgentQuestionOption[];
    status: string;
    agent_code: string | null;
    addressee_user_id: string;
    answer_text: string | null;
    answered_actor_label: string | null;
    answered_by_user_id: string | null;
    answered_by_name: string | null;
    created_at: Date;
    answered_at: Date | null;
    addressee_name: string;
  }>(
    `SELECT q.id, q.kind, q.question, q.options, q.status, q.agent_code,
            q.addressee_user_id::text AS addressee_user_id,
            q.answer_text, q.answered_actor_label, q.answered_by_user_id::text AS answered_by_user_id,
            q.created_at, q.answered_at,
            u.full_name AS addressee_name,
            ans.full_name AS answered_by_name
       FROM ork_agent_questions q
       JOIN users u ON u.id = q.addressee_user_id
       LEFT JOIN users ans ON ans.id = q.answered_by_user_id
      WHERE q.claim_id = $1::uuid AND q.status IN ('open', 'answered')
      ORDER BY q.created_at ASC`,
    [claimId],
  );
  const allowAnswer = claimAllowsAgentQuestionAnswer(claim);
  const rows: ClaimChatQuestionForLk[] = [];
  for (const row of r.rows) {
    const agentTitle = resolveOrkAgentTitle(row.agent_code ?? "coordinator", catalog) || "Агент";
    const canAnswer =
      allowAnswer
      && row.status === "open"
      && Boolean(await resolveQuestionActor(db, row.id, row.addressee_user_id, actor));
    const answeredBy =
      row.answered_actor_label?.trim()
      || row.answered_by_name?.trim()
      || null;
    rows.push({
      id: row.id,
      kind: row.kind,
      agent_title: agentTitle,
      question: row.question,
      options: (row.options ?? []).map((o) => ({ key: o.key, label: o.label ?? null })),
      status: row.status === "answered" ? "answered" : "open",
      addressee_name: row.addressee_name,
      can_answer: canAnswer,
      answer_text: row.answer_text,
      answered_by: answeredBy,
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      answered_at:
        row.answered_at instanceof Date ? row.answered_at.toISOString() : row.answered_at ? String(row.answered_at) : null,
    });
  }
  return rows;
}

export async function loadClaimAgentQuestionForCard(
  db: Db,
  claimId: string,
  claimStage: string | null,
  actor: OrkActor,
): Promise<Record<string, unknown> | null> {
  const open = await db.query<{
    id: string;
    kind: string;
    question: string;
    options: AgentQuestionOption[];
    status: string;
    stage: string;
    addressee_user_id: string;
    addressee_source: string;
    answer_text: string | null;
    answer_option_key: string | null;
    answered_actor_label: string | null;
    answered_at: Date | null;
    remember: boolean;
    kb_upload_id: string | null;
    created_at: Date;
    reminded_at: Date | null;
    escalated_at: Date | null;
    test_mode: boolean;
    agent_code: string | null;
    addressee_name: string;
  }>(
    `SELECT q.*, u.full_name AS addressee_name
       FROM ork_agent_questions q
       JOIN users u ON u.id = q.addressee_user_id
      WHERE q.claim_id = $1::uuid
        AND (q.status = 'open' OR (q.status = 'answered' AND q.stage = $2))
      ORDER BY CASE WHEN q.status = 'open' THEN 0 ELSE 1 END, q.answered_at DESC NULLS LAST, q.created_at DESC
      LIMIT 1`,
    [claimId, claimStage ?? ""],
  );
  const row = open.rows[0];
  if (!row) return null;
  const timing = await questionTiming(db, row);
  const kb = await resolveAgentQuestionKbState(db, row);
  const canAnswer =
    row.status === "open" && Boolean(await resolveQuestionActor(db, row.id, row.addressee_user_id, actor));
  const canReassign = row.status === "open" && (await canReassignAgentQuestion(db, row.id, actor));
  const isAddressee =
    actor.userId === row.addressee_user_id ||
    (await db.query(
      `SELECT 1 FROM user_work_settings ws WHERE ws.user_id = $1::uuid AND ws.absent AND ws.deputy_user_id = $2::uuid`,
      [row.addressee_user_id, actor.userId],
    )).rowCount;
  const canRemind = row.status === "open" && !isAddressee;
  const files =
    row.status === "answered"
      ? (
          await db.query<{ id: string; name: string; byte_size: number; mime_type: string }>(
            `SELECT id::text, name, byte_size, mime_type FROM ork_agent_question_files WHERE question_id = $1`,
            [row.id],
          )
        ).rows
      : [];
  const enrichedOptions = await Promise.all(
    (row.options ?? []).map(async (o) => {
      if (!o.kb_entry_id) return o;
      const e = await db.query<{ title: string }>(`SELECT title FROM kb_entries WHERE id = $1::uuid`, [o.kb_entry_id]);
      return { ...o, kb_entry_title: e.rows[0]?.title ?? null };
    }),
  );
  return {
    id: row.id,
    kind: row.kind,
    question: row.question,
    options: enrichedOptions,
    status: row.status,
    stage: row.stage,
    addressee: { user_id: row.addressee_user_id, name: row.addressee_name, source: row.addressee_source },
    answer_text: row.answer_text,
    answer_option_key: row.answer_option_key,
    answered_actor_label: row.answered_actor_label,
    answered_at: row.answered_at,
    remember: row.remember,
    can_answer: canAnswer,
    is_addressee: Boolean(isAddressee),
    can_reassign: canReassign,
    can_remind: canRemind,
    ...timing,
    kb,
    files: files.map((f) => ({ file_id: f.id, name: f.name, size: f.byte_size, mime: f.mime_type })),
    agent_code: row.agent_code,
    created_at: row.created_at,
  };
}

export async function listAgentQuestionAssignees(db: Db): Promise<Array<{ user_id: string; full_name: string; subtitle: string }>> {
  const r = await db.query<{ user_id: string; full_name: string; ork_role: string | null; role: string }>(
    `SELECT u.id::text AS user_id, u.full_name, p.ork_role, u.role
       FROM users u
       LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active
      WHERE u.status = 'active'
      ORDER BY u.full_name`,
  );
  return r.rows.map((row) => ({
    user_id: row.user_id,
    full_name: row.full_name,
    subtitle: row.ork_role ?? row.role ?? "",
  }));
}

export type OpenAgentQuestionListItem = {
  claim_id: string;
  claim_no: string;
  client_name: string;
  question_id: string;
  kind: "decision" | "client_text";
  question_preview: string;
  created_at: string;
};

function openAgentQuestionsFilterSql(actor: OrkActor, params: unknown[]): string {
  let filter = "q.status = 'open' AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.closed_at IS NULL";
  if (actor.lkRole !== "admin") {
    params.push(actor.userId);
    filter += ` AND (q.addressee_user_id = $${params.length}::uuid OR EXISTS (
      SELECT 1 FROM user_work_settings ws
      WHERE ws.user_id = q.addressee_user_id AND ws.absent AND ws.deputy_user_id = $${params.length}::uuid
    ))`;
  }
  return filter;
}

/** Distinct claim ids with open agent questions (same visibility as inbox list). */
export async function listDistinctOpenAgentQuestionClaimIds(db: Db, actor: OrkActor): Promise<string[]> {
  const params: unknown[] = [];
  const filter = openAgentQuestionsFilterSql(actor, params);
  const r = await db.query<{ id: string }>(
    `SELECT DISTINCT c.id::text AS id
       FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id
      WHERE ${filter}`,
    params,
  );
  return r.rows.map((row) => row.id);
}

export async function countDistinctOpenAgentQuestionClaims(db: Db, actor: OrkActor): Promise<number> {
  const ids = await listDistinctOpenAgentQuestionClaimIds(db, actor);
  return ids.length;
}

export async function listOpenAgentQuestionsForActor(db: Db, actor: OrkActor): Promise<OpenAgentQuestionListItem[]> {
  const params: unknown[] = [];
  const filter = openAgentQuestionsFilterSql(actor, params);
  const r = await db.query<{
    claim_id: string;
    claim_no: string;
    client_name: string;
    question_id: string;
    kind: "decision" | "client_text";
    question: string;
    created_at: Date;
  }>(
    `SELECT c.id::text AS claim_id, c.claim_no, c.client_name, q.id AS question_id, q.kind, q.question, q.created_at
       FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id
      WHERE ${filter}
      ORDER BY q.created_at DESC LIMIT 50`,
    params,
  );
  return r.rows.map((row) => ({
    claim_id: row.claim_id,
    claim_no: row.claim_no,
    client_name: row.client_name,
    question_id: row.question_id,
    kind: row.kind,
    question_preview: row.question.length > 120 ? `${row.question.slice(0, 117)}…` : row.question,
    created_at: row.created_at.toISOString(),
  }));
}

export async function loadOpenQuestionForAgentWork(db: Db, claimId: string): Promise<OpenQuestionSnap | null> {
  const r = await db.query<{
    question: string;
    agent_code: string | null;
    addressee_user_id: string;
    addressee_name: string;
    ork_role: string | null;
    created_at: Date;
  }>(
    `SELECT q.question, q.agent_code, q.addressee_user_id::text, u.full_name AS addressee_name, p.ork_role,
            q.created_at
       FROM ork_agent_questions q
       JOIN users u ON u.id = q.addressee_user_id
       LEFT JOIN ork_profiles p ON p.user_id = q.addressee_user_id AND p.active
      WHERE q.claim_id = $1::uuid AND q.status = 'open'
      ORDER BY q.created_at DESC
      LIMIT 1`,
    [claimId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const roleKey = (row.ork_role ?? "").trim();
  const toRole = roleKey ? (ORK_ROLE_LABELS[roleKey as keyof typeof ORK_ROLE_LABELS] ?? roleKey) : "";
  return {
    text: row.question,
    to_name: row.addressee_name,
    to_role: toRole,
    addressee_user_id: row.addressee_user_id,
    agent_code: row.agent_code,
    created_at: row.created_at ? row.created_at.toISOString() : null,
  };
}

export async function userMayViewQuestionFile(
  db: Db,
  questionId: string,
  actor: OrkActor,
): Promise<boolean> {
  const r = await db.query<{ claim_id: string; addressee_user_id: string; status: string }>(
    `SELECT claim_id::text, addressee_user_id::text, status FROM ork_agent_questions WHERE id = $1`,
    [questionId],
  );
  const row = r.rows[0];
  if (!row) return false;
  if (actor.lkRole === "admin" || canEditOrkClaimSettings(actor)) return true;
  if (row.status === "open" && (await resolveQuestionActor(db, questionId, row.addressee_user_id, actor))) return true;
  const claim = await db.query(`SELECT 1 FROM ork_claims c WHERE c.id = $1::uuid`, [row.claim_id]);
  return Boolean(claim.rowCount);
}