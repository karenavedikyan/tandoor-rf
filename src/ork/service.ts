import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { writeOrkAudit } from "./audit";
import { loadOrkConfig } from "./config";
import {
  clip,
  formatRub,
  ORK_CATEGORIES,
  ORK_STAGES,
  ORK_TYPES,
  redactPersonalData,
  shortPersonName,
  toMskIso,
  toMskShort,
} from "./format";
import { resolveOrkMaxApi } from "./max-client";
import { aggregateDualDecision, mapStageToActionCode, resolveApprovers } from "./approval-resolve";
import { attachClaimClientGuid } from "./claim-client";
import { OrkError } from "./errors";
import type { ApprovalInput, ClaimInput } from "./validate";
import type { MaxInlineButton } from "../tanbot-max/delivery-transport";

export { OrkError } from "./errors";

type Db = Pool | PoolClient;

export async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export type OrkSettings = { thresholdRub: number; globalTestMode: boolean };

export async function loadOrkSettings(db: Db): Promise<OrkSettings> {
  const r = await db.query<{ second_approver_threshold_rub: string; global_test_mode: boolean }>(
    "SELECT second_approver_threshold_rub::text, global_test_mode FROM ork_settings WHERE id = 1",
  );
  const row = r.rows[0];
  return { thresholdRub: row ? Number(row.second_approver_threshold_rub) : 20000, globalTestMode: row ? row.global_test_mode : true };
}

export function claimLkUrl(claimId: string): string {
  return `${loadOrkConfig().publicOrigin}/ork/claims/${claimId}`;
}

function newApprovalId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(20);
  let out = "apr_";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/* ------------------------------------------------------------------ claims */

export async function upsertClaim(pool: Pool, input: ClaimInput): Promise<{ claimId: string; created: boolean }> {
  return withTx(pool, async (db) => {
    const settings = await loadOrkSettings(db);
    const testMode = input.testMode ?? settings.globalTestMode;
    const r = await db.query<{ id: string; inserted: boolean }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, b24_url, appeal_created_at, client_name, client_inn, client_phone,
          client_is_top, client_is_key, manager_name, manager_b24_id, fields, category, claim_type, stage, sla,
          amount_estimate, repeat_of, agent_blocks, drafts, test_mode, closed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16::jsonb,$17,$18::bigint[],$19::jsonb,$20::jsonb,$21,
               CASE WHEN $15 = 'P7' THEN NOW() ELSE NULL END)
       ON CONFLICT (b24_task_id) DO UPDATE SET
          claim_no=EXCLUDED.claim_no, b24_url=EXCLUDED.b24_url, appeal_created_at=EXCLUDED.appeal_created_at,
          client_name=EXCLUDED.client_name, client_inn=EXCLUDED.client_inn, client_phone=EXCLUDED.client_phone,
          client_is_top=EXCLUDED.client_is_top, client_is_key=EXCLUDED.client_is_key, manager_name=EXCLUDED.manager_name,
          manager_b24_id=EXCLUDED.manager_b24_id, fields=EXCLUDED.fields, category=EXCLUDED.category,
          claim_type=EXCLUDED.claim_type, stage=EXCLUDED.stage, sla=EXCLUDED.sla, amount_estimate=EXCLUDED.amount_estimate,
          repeat_of=EXCLUDED.repeat_of, agent_blocks=EXCLUDED.agent_blocks, drafts=EXCLUDED.drafts,
          test_mode=EXCLUDED.test_mode,
          closed_at = CASE WHEN EXCLUDED.stage = 'P7' THEN COALESCE(ork_claims.closed_at, NOW()) ELSE NULL END,
          updated_at=NOW()
       RETURNING id::text, (xmax = 0) AS inserted`,
      [
        input.b24TaskId, input.claimNo, input.b24Url, input.appealCreatedAt, input.client.name, input.client.inn,
        input.client.phone, input.client.isTop, input.client.isKey, input.manager.name, input.manager.b24Id,
        JSON.stringify(input.fields), input.category, input.type, input.stage, JSON.stringify(input.sla),
        input.amountEstimate, input.repeatOf, JSON.stringify(input.agentBlocks), JSON.stringify(input.drafts), testMode,
      ],
    );
    const row = r.rows[0]!;
    await attachClaimClientGuid(db, row.id, input.client.inn);
    if (input.currentAgentCode) {
      await db.query(
        `UPDATE ork_claims SET current_agent_code=$2, agent_status=$3, agent_status_label=$4, updated_at=NOW() WHERE id=$1::uuid`,
        [row.id, input.currentAgentCode, input.agentStatus ?? "", input.agentStatusLabel ?? ""],
      );
    }
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, agent_code)
       VALUES ($1::uuid, 'claim_upsert', $2, 'ИИ-агент ОРК', $3::jsonb, $4)`,
      [row.id, row.inserted ? "Претензия создана агентом" : "Претензия обновлена агентом",
        JSON.stringify({ stage: input.stage }), input.currentAgentCode ?? null],
    );
    return { claimId: row.id, created: row.inserted };
  });
}

type ClaimRow = {
  id: string; b24_task_id: string; claim_no: string; client_name: string; client_is_top: boolean; client_is_key: boolean;
  stage: string | null; category: string | null; claim_type: string | null; fields: Record<string, unknown>;
  amount_estimate: string | null; repeat_of: string[]; test_mode: boolean; closed_at: Date | null; lk_client_guid: string | null;
};

async function findClaimByTask(db: Db, b24TaskId: number, lock = false): Promise<ClaimRow | null> {
  const r = await db.query<ClaimRow>(
    `SELECT id::text, b24_task_id::text, claim_no, client_name, client_is_top, client_is_key, stage, category, claim_type,
            fields, amount_estimate::text, repeat_of::text[], test_mode, closed_at, lk_client_guid::text
       FROM ork_claims WHERE b24_task_id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [b24TaskId],
  );
  return r.rows[0] ?? null;
}

export async function addClaimLog(pool: Pool, b24TaskId: number, text: string): Promise<{ eventId: number }> {
  const claim = await findClaimByTask(pool, b24TaskId);
  if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  const r = await pool.query<{ id: string }>(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label) VALUES ($1::uuid, 'agent_log', $2, 'ИИ-агент ОРК') RETURNING id::text`,
    [claim.id, text],
  );
  return { eventId: Number(r.rows[0]!.id) };
}

/* -------------------------------------------------------------- approvals */

type ApproverCandidate = { userId: string; orkRole: string; reason: "requested" | "threshold" | "top_key" | "repeat" | "stage" };

async function profilesByRoles(db: Db, roles: string[]): Promise<Array<{ user_id: string; ork_role: string }>> {
  if (!roles.length) return [];
  const r = await db.query<{ user_id: string; ork_role: string }>(
    `SELECT p.user_id::text, p.ork_role FROM ork_profiles p JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status = 'active' AND p.ork_role = ANY($1::text[]) ORDER BY p.created_at`,
    [roles],
  );
  return r.rows;
}

/** Second-approver rules (ТЗ п.6). Returns the reasons that require the sales head (РОП). */
export async function secondApproverReasons(
  db: Db,
  claim: ClaimRow,
  stage: string,
  amount: number | null,
  settings: OrkSettings,
): Promise<Array<"threshold" | "top_key" | "repeat" | "stage">> {
  const reasons: Array<"threshold" | "top_key" | "repeat" | "stage"> = [];
  if (amount !== null && amount > settings.thresholdRub) reasons.push("threshold");
  if (claim.client_is_top || claim.client_is_key) reasons.push("top_key");
  let repeat = claim.repeat_of.length > 0;
  if (!repeat && claim.client_name.trim()) {
    const open = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claims WHERE LOWER(client_name) = LOWER($1) AND closed_at IS NULL`,
      [claim.client_name],
    );
    repeat = Number(open.rows[0]?.n ?? 0) >= 2;
  }
  const product = typeof claim.fields.product === "string" ? claim.fields.product.trim() : "";
  if (!repeat && product) {
    const sameModel = await db.query(
      `SELECT 1 FROM ork_claims WHERE id <> $1::uuid AND LOWER(fields->>'product') = LOWER($2)
          AND created_at >= NOW() - INTERVAL '30 days' LIMIT 1`,
      [claim.id, product],
    );
    repeat = (sameModel.rowCount ?? 0) > 0;
  }
  if (repeat) reasons.push("repeat");
  return reasons;
}

export async function createApproval(pool: Pool, input: ApprovalInput): Promise<{ approvalId: string; status: "pending" }> {
  if (input.section !== "ork" || input.objectType !== "claim") {
    throw new OrkError(422, "SECTION_UNSUPPORTED", "В релизе 1 поддерживаются только раздел ork и объект claim.");
  }
  const result = await withTx(pool, async (db) => {
    const claim = await findClaimByTask(db, input.claimB24TaskId, true);
    if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена. Сначала создайте её через PUT /claims.");
    if (claim.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Претензия закрыта.");
    const settings = await loadOrkSettings(db);
    const amount = input.amount ?? (claim.amount_estimate !== null ? Number(claim.amount_estimate) : null);
    const repeatHints = await secondApproverReasons(db, claim, input.stage, amount, settings);
    const actionCode = mapStageToActionCode(input.stage, claim.client_is_top, claim.client_is_key);
    const resolved = await resolveApprovers(db, {
      actionCode,
      stage: input.stage,
      clientGuid: claim.lk_client_guid,
      amount,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: repeatHints,
    });
    if (!resolved.length) throw new OrkError(422, "APPROVER_NOT_FOUND", "Не найден согласующий по правилам.");
    const rules: string[] = resolved.some((a) => a.slot === 2) ? repeatHints : [];
    const approvalId = newApprovalId();
    const testMode = claim.test_mode || settings.globalTestMode;
    const awaitingSecond = resolved.some((a) => a.slot === 2);
    await db.query(
      `INSERT INTO ork_approvals (id, claim_id, stage, question, options, amount, draft_kind, draft_text, due_at, priority,
          requested_roles, rules_applied, test_mode, section, object_type, action_code, awaiting_second)
       VALUES ($1,$2::uuid,$3,$4,$5::text[],$6,$7,$8,$9,$10,$11::text[],$12::text[],$13,$14,$15,$16,$17)`,
      [approvalId, claim.id, input.stage, input.question, input.options, amount, input.draftKind, input.draftText,
        input.dueAt, input.priority, input.approverRoles, rules, testMode, input.section, input.objectType, actionCode, awaitingSecond],
    );
    for (const c of resolved) {
      await db.query(
        `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
         VALUES ($1, $2::uuid, $3, $4, $5)`,
        [approvalId, c.userId, c.orkRole, c.reason, c.slot],
      );
    }
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_label, payload)
       VALUES ($1::uuid, 'approval_created', $2, $3, 'ИИ-агент ОРК', $4::jsonb)`,
      [claim.id, input.question, approvalId, JSON.stringify({ stage: input.stage, actionCode, rules, approvers: resolved.length })],
    );
    return { approvalId };
  });
  await sendApprovalToMax(pool, result.approvalId);
  return { approvalId: result.approvalId, status: "pending" };
}

/* ---------------------------------------------------------- MAX messages */

type ApprovalView = {
  id: string; claim_id: string; stage: string; question: string; options: string[]; amount: string | null;
  due_at: Date | null; status: string; decision: string | null; test_mode: boolean; claim_no: string;
  b24_task_id: string; client_name: string; category: string | null; claim_type: string | null; product: string | null;
  rules_applied: string[];
};

async function loadApprovalView(db: Db, approvalId: string): Promise<ApprovalView | null> {
  const r = await db.query<ApprovalView>(
    `SELECT a.id, a.claim_id::text, a.stage, a.question, a.options, a.amount::text, a.due_at, a.status, a.decision,
            a.test_mode, c.claim_no, c.b24_task_id::text, c.client_name, c.category, c.claim_type,
            c.fields->>'product' AS product, a.rules_applied
       FROM ork_approvals a JOIN ork_claims c ON c.id = a.claim_id WHERE a.id = $1`,
    [approvalId],
  );
  return r.rows[0] ?? null;
}

const RULE_LABELS: Record<string, string> = {
  threshold: "сумма выше порога",
  top_key: "ТОП/ключевой клиент",
  repeat: "повторная претензия",
  stage: "этап требует РОП",
};

/** MAX text: no phones, no INN; free text is masked defensively. */
export function buildApprovalMaxText(a: ApprovalView): string {
  const tags = [a.category ? ORK_CATEGORIES[a.category] ?? a.category : null, a.claim_type ? ORK_TYPES[a.claim_type] ?? a.claim_type : null]
    .filter(Boolean)
    .join(", ");
  const head = [`№${a.claim_no}`, a.client_name ? clip(a.client_name, 60) : null, a.product ? `${clip(a.product, 80)}${tags ? ` (${tags})` : ""}` : null]
    .filter(Boolean)
    .join(" · ");
  const lines = [
    a.test_mode ? "[ТЕСТ]" : null,
    head,
    `Этап: ${ORK_STAGES[a.stage] ?? a.stage}`,
    `Вопрос: ${clip(a.question, 1500)}`,
    `Сумма: ${formatRub(a.amount === null ? null : Number(a.amount))}   Срок решения: ${a.due_at ? toMskShort(a.due_at) : "—"}`,
    a.rules_applied.length ? `Нужны два «Ок»: ${a.rules_applied.map((r) => RULE_LABELS[r] ?? r).join(", ")}` : null,
  ].filter((l): l is string => Boolean(l));
  return redactPersonalData(lines.join("\n"));
}

function approvalButtons(a: ApprovalView): MaxInlineButton[][] {
  const labels: Record<string, string> = { ok: "Ок", no: "Нет", edit: "Правка" };
  const row: MaxInlineButton[] = ["ok", "no", "edit"]
    .filter((o) => a.options.includes(o))
    .map((o) => ({ type: "callback", text: labels[o]!, payload: `ork:${a.id}:${o}` }));
  return [row, [{ type: "link", text: "Открыть в ЛК", url: claimLkUrl(a.claim_id) }]];
}

export async function sendApprovalToMax(pool: Pool, approvalId: string): Promise<void> {
  const view = await loadApprovalView(pool, approvalId);
  if (!view) return;
  const config = loadOrkConfig();
  const api = resolveOrkMaxApi(config);
  const approvers = await pool.query<{ user_id: string; max_user_id: string | null }>(
    `SELECT aa.user_id::text, p.max_user_id::text FROM ork_approval_approvers aa
       LEFT JOIN ork_profiles p ON p.user_id = aa.user_id
      WHERE aa.approval_id = $1 AND aa.max_message_id IS NULL AND aa.closed_without_decision = FALSE`,
    [approvalId],
  );
  const text = buildApprovalMaxText(view);
  for (const ap of approvers.rows) {
    let status: "sent" | "failed" | "not_linked" | "disabled";
    let messageId: string | null = null;
    let chatId: bigint | null = null;
    let code: string | undefined;
    if (!api) status = "disabled";
    else if (!ap.max_user_id) status = "not_linked";
    else {
      const sent = await api.sendMessage({ userId: BigInt(ap.max_user_id), text, buttons: approvalButtons(view) });
      if (sent.ok) {
        status = "sent";
        messageId = sent.messageId;
        chatId = sent.chatId;
      } else {
        status = "failed";
        code = sent.code;
      }
    }
    await pool.query(
      `UPDATE ork_approval_approvers SET max_delivery_status=$3, max_message_id=$4, max_chat_id=$5 WHERE approval_id=$1 AND user_id=$2::uuid`,
      [approvalId, ap.user_id, status, messageId, chatId === null ? null : chatId.toString()],
    );
    await writeOrkAudit(pool, { channel: "max_out", action: "approval.send", actorUserId: ap.user_id, target: approvalId, details: { status, code } });
  }
}

async function editApproverMessages(
  pool: Pool,
  approvalId: string,
  footer: (approverUserId: string) => string | null,
  keepButtonsFor: Set<string> = new Set(),
): Promise<void> {
  const api = resolveOrkMaxApi(loadOrkConfig());
  if (!api) return;
  const view = await loadApprovalView(pool, approvalId);
  if (!view) return;
  const rows = await pool.query<{ user_id: string; max_message_id: string }>(
    `SELECT user_id::text, max_message_id FROM ork_approval_approvers WHERE approval_id=$1 AND max_message_id IS NOT NULL`,
    [approvalId],
  );
  const base = buildApprovalMaxText(view);
  for (const row of rows.rows) {
    const tail = footer(row.user_id);
    if (tail === null) continue;
    const result = await api.editMessage({
      messageId: row.max_message_id,
      text: `${base}\n\n${tail}`,
      buttons: keepButtonsFor.has(row.user_id) ? approvalButtons(view) : undefined,
    });
    await writeOrkAudit(pool, { channel: "max_out", action: "approval.edit_message", actorUserId: row.user_id, target: approvalId, details: { ok: result.ok, code: result.code } });
  }
}

/* --------------------------------------------------------------- decisions */

export type DecisionInput = {
  approvalId: string;
  userId: string;
  decision: "ok" | "no" | "edit";
  comment: string;
  editedDraftText: string | null;
  channel: "max" | "lk";
};

export type DecisionResult =
  | { kind: "final"; decision: "ok" | "no" | "edit"; outboxId: number | null; decidedAt: Date; decidedByName: string }
  | { kind: "partial"; decidedAt: Date }
  | { kind: "already_decided" }
  | { kind: "closed"; status: string }
  | { kind: "not_approver" }
  | { kind: "not_found" };

export async function recordDecision(pool: Pool, input: DecisionInput): Promise<DecisionResult> {
  const result = await withTx<DecisionResult>(pool, async (db) => {
    const ar = await db.query<{ id: string; claim_id: string; status: string; options: string[]; stage: string; test_mode: boolean; draft_text: string | null }>(
      `SELECT id, claim_id::text, status, options, stage, test_mode, draft_text FROM ork_approvals WHERE id=$1 FOR UPDATE`,
      [input.approvalId],
    );
    const approval = ar.rows[0];
    if (!approval) return { kind: "not_found" };
    if (approval.status !== "pending") return { kind: "closed", status: approval.status };
    const me = await db.query<{ decision: string | null; ork_role: string }>(
      `SELECT decision, ork_role FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [input.approvalId, input.userId],
    );
    const mine = me.rows[0];
    if (!mine) return { kind: "not_approver" };
    if (mine.decision) return { kind: "already_decided" };
    if (!approval.options.includes(input.decision)) throw new OrkError(422, "OPTION_NOT_ALLOWED", "Этот вариант решения недоступен.");
    const edited = input.editedDraftText !== null && input.editedDraftText !== (approval.draft_text ?? "") ? input.editedDraftText : null;
    const now = await db.query<{ now: Date }>("SELECT NOW() AS now");
    const decidedAt = now.rows[0]!.now;
    await db.query(
      `UPDATE ork_approval_approvers SET decision=$3, comment=$4, edited_draft_text=$5, channel=$6, decided_at=$7
        WHERE approval_id=$1 AND user_id=$2::uuid`,
      [input.approvalId, input.userId, input.decision, input.comment || null, edited, input.channel, decidedAt],
    );
    const pending = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers WHERE approval_id=$1 AND decision IS NULL`,
      [input.approvalId],
    );
    const user = await db.query<{ full_name: string; b24_user_id: string | null }>(
      `SELECT u.full_name, p.b24_user_id::text FROM users u LEFT JOIN ork_profiles p ON p.user_id=u.id WHERE u.id=$1::uuid`,
      [input.userId],
    );
    const actorName = user.rows[0]?.full_name ?? "";
    const pendingCount = Number(pending.rows[0]?.n ?? 0);
    // Close parallel approvers on the same slot after the first answer.
    await db.query(
      `UPDATE ork_approval_approvers SET closed_without_decision = TRUE, closed_note = 'Ответил другой сотрудник'
        WHERE approval_id = $1 AND approver_slot = (SELECT approver_slot FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid)
          AND user_id <> $2::uuid AND decision IS NULL`,
      [input.approvalId, input.userId],
    );
    const pendingAfter = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_approval_approvers
        WHERE approval_id=$1 AND decision IS NULL AND closed_without_decision = FALSE`,
      [input.approvalId],
    );
    const isFinal = Number(pendingAfter.rows[0]?.n ?? 0) === 0;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'approval_decision', $2, $3, $4::uuid, $5, $6::jsonb)`,
      [approval.claim_id, input.comment, input.approvalId, input.userId, actorName,
        JSON.stringify({ decision: input.decision, channel: input.channel, final: isFinal, draft_edited: edited !== null })],
    );
    if (!isFinal) {
      await db.query("UPDATE ork_approvals SET awaiting_second = TRUE, updated_at=NOW() WHERE id=$1", [input.approvalId]);
      return { kind: "partial", decidedAt };
    }
    const slots = await db.query<{ approver_slot: number; decision: string }>(
      `SELECT approver_slot, decision FROM ork_approval_approvers
        WHERE approval_id=$1 AND decision IS NOT NULL ORDER BY approver_slot, decided_at`,
      [input.approvalId],
    );
    const finalDecision = slots.rows.length > 1
      ? aggregateDualDecision(slots.rows.map((r) => ({ slot: r.approver_slot, decision: r.decision as "ok" | "no" | "edit" })))
      : input.decision;
    await db.query(
      `UPDATE ork_approvals SET status='decided', decision=$2, decided_at=$3, awaiting_second=FALSE, updated_at=NOW() WHERE id=$1`,
      [input.approvalId, finalDecision, decidedAt],
    );
    await db.query("DELETE FROM ork_max_pending_comments WHERE approval_id=$1", [input.approvalId]);
    const claim = await db.query<{ b24_task_id: string; claim_no: string }>(
      "SELECT b24_task_id::text, claim_no FROM ork_claims WHERE id=$1::uuid",
      [approval.claim_id],
    );
    const all = await db.query<{ full_name: string; b24_user_id: string | null; ork_role: string; decision: string; comment: string | null; channel: string; decided_at: Date; edited_draft_text: string | null }>(
      `SELECT u.full_name, p.b24_user_id::text, aa.ork_role, aa.decision, aa.comment, aa.channel, aa.decided_at, aa.edited_draft_text
         FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id LEFT JOIN ork_profiles p ON p.user_id=aa.user_id
        WHERE aa.approval_id=$1 AND aa.decision IS NOT NULL ORDER BY aa.decided_at`,
      [input.approvalId],
    );
    const lastEdited = [...all.rows].reverse().find((r) => r.edited_draft_text !== null)?.edited_draft_text ?? null;
    const payload = {
      event: "approval.decided",
      approval_id: input.approvalId,
      claim_b24_task_id: Number(claim.rows[0]!.b24_task_id),
      claim_no: claim.rows[0]!.claim_no,
      stage: approval.stage,
      decision: finalDecision,
      comment: input.comment,
      edited_draft_text: lastEdited,
      decided_by: {
        name: actorName,
        b24_id: user.rows[0]?.b24_user_id ? Number(user.rows[0].b24_user_id) : null,
        role: mine.ork_role,
      },
      decided_at: toMskIso(decidedAt),
      channel: input.channel,
      test_mode: approval.test_mode,
      approvals: all.rows.map((r) => ({
        name: r.full_name,
        b24_id: r.b24_user_id ? Number(r.b24_user_id) : null,
        role: r.ork_role,
        decision: r.decision,
        comment: r.comment ?? "",
        channel: r.channel,
        decided_at: toMskIso(r.decided_at),
      })),
    };
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId(input.approvalId, "decided"), "approval.decided", payload);
    return { kind: "final", decision: finalDecision, outboxId, decidedAt, decidedByName: actorName };
  });
  await writeOrkAudit(pool, {
    channel: input.channel === "max" ? "max_in" : "lk",
    action: `approval.decide.${input.decision}`,
    actorUserId: input.userId,
    target: input.approvalId,
    details: { result: result.kind },
  });
  if (result.kind === "final") {
    deliverSoon(pool, result.outboxId);
    const marks: Record<string, string> = { ok: "✔ Согласовано", no: "✖ Отказ", edit: "✎ На правку" };
    const footer = `${marks[result.decision]}: ${shortPersonName(result.decidedByName)} · ${toMskShort(result.decidedAt)}`;
    await editApproverMessages(pool, input.approvalId, () => footer);
  } else if (result.kind === "partial") {
    const secondName = await pool.query<{ n: string }>(
      `SELECT u.full_name AS n FROM ork_approval_approvers aa JOIN users u ON u.id = aa.user_id
        WHERE aa.approval_id = $1 AND aa.approver_slot = 2 AND aa.decision IS NULL LIMIT 1`,
      [input.approvalId],
    );
    const waitLabel = shortPersonName(secondName.rows[0]?.n ?? "второй согласующий");
    await editApproverMessages(pool, input.approvalId, (uid) => (
      uid === input.userId
        ? `✔ Ваш ответ учтён · ${toMskShort(result.decidedAt)}. Ждём второго ответа.`
        : `Ждём второго ответа: ${waitLabel}`
    ), new Set([input.userId]));
  }
  return result;
}

export async function cancelApproval(pool: Pool, approvalId: string): Promise<{ status: string; changed: boolean }> {
  const r = await withTx(pool, async (db) => {
    const ar = await db.query<{ status: string; claim_id: string }>(
      "SELECT status, claim_id::text FROM ork_approvals WHERE id=$1 FOR UPDATE",
      [approvalId],
    );
    const row = ar.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Запрос не найден.");
    if (row.status === "cancelled") return { status: "cancelled", changed: false };
    if (row.status !== "pending") throw new OrkError(409, "ALREADY_DECIDED", "Решение уже принято, отмена невозможна.");
    await db.query("UPDATE ork_approvals SET status='cancelled', cancelled_at=NOW(), updated_at=NOW() WHERE id=$1", [approvalId]);
    await db.query("DELETE FROM ork_max_pending_comments WHERE approval_id=$1", [approvalId]);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_label) VALUES ($1::uuid, 'approval_cancelled', 'Запрос отменён агентом', $2, 'ИИ-агент ОРК')`,
      [row.claim_id, approvalId],
    );
    return { status: "cancelled", changed: true };
  });
  if (r.changed) await editApproverMessages(pool, approvalId, () => "Отменено");
  return r;
}

export async function listApprovalsForAgent(
  pool: Pool,
  status: "pending" | "decided" | "cancelled" | null,
  since: string | null,
): Promise<unknown[]> {
  const r = await pool.query<{
    id: string; status: string; decision: string | null; stage: string; b24_task_id: string; claim_no: string;
    decided_at: Date | null; created_at: Date; updated_at: Date; approvers: unknown;
  }>(
    `SELECT a.id, a.status, a.decision, a.stage, c.b24_task_id::text, c.claim_no, a.decided_at, a.created_at, a.updated_at,
            COALESCE((SELECT json_agg(json_build_object('name', u.full_name, 'b24_id', p.b24_user_id, 'role', aa.ork_role,
                       'reason', aa.reason, 'decision', aa.decision, 'comment', COALESCE(aa.comment, ''),
                       'channel', aa.channel, 'decided_at', aa.decided_at) ORDER BY aa.created_at)
                FROM ork_approval_approvers aa JOIN users u ON u.id=aa.user_id LEFT JOIN ork_profiles p ON p.user_id=aa.user_id
               WHERE aa.approval_id=a.id), '[]'::json) AS approvers
       FROM ork_approvals a JOIN ork_claims c ON c.id=a.claim_id
      WHERE ($1::text IS NULL OR a.status=$1) AND ($2::timestamptz IS NULL OR a.updated_at >= $2::timestamptz)
      ORDER BY a.updated_at DESC LIMIT 500`,
    [status, since],
  );
  return r.rows.map((row) => ({
    approval_id: row.id,
    status: row.status,
    decision: row.decision,
    stage: row.stage,
    claim_b24_task_id: Number(row.b24_task_id),
    claim_no: row.claim_no,
    decided_at: row.decided_at ? toMskIso(row.decided_at) : null,
    created_at: toMskIso(row.created_at),
    updated_at: toMskIso(row.updated_at),
    approvers: row.approvers,
  }));
}

export async function notifyUser(pool: Pool, b24UserId: number, text: string, claimB24TaskId: number | null): Promise<{ status: string }> {
  const p = await pool.query<{ user_id: string; max_user_id: string | null }>(
    `SELECT p.user_id::text, p.max_user_id::text FROM ork_profiles p JOIN users u ON u.id=p.user_id
      WHERE p.active AND u.status='active' AND p.b24_user_id=$1`,
    [b24UserId],
  );
  const profile = p.rows[0];
  if (!profile) throw new OrkError(404, "USER_NOT_FOUND", "Нет активного профиля ОРК с таким ID Б24.");
  let prefix = "";
  let link: MaxInlineButton[][] | undefined;
  if (claimB24TaskId !== null) {
    const claim = await findClaimByTask(pool, claimB24TaskId);
    if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    prefix = `${claim.test_mode ? "[ТЕСТ]\n" : ""}№${claim.claim_no}\n`;
    link = [[{ type: "link", text: "Открыть в ЛК", url: claimLkUrl(claim.id) }]];
  }
  const api = resolveOrkMaxApi(loadOrkConfig());
  let status = "disabled";
  if (api && !profile.max_user_id) status = "not_linked";
  else if (api && profile.max_user_id) {
    const sent = await api.sendMessage({ userId: BigInt(profile.max_user_id), text: redactPersonalData(`${prefix}${text}`), buttons: link });
    status = sent.ok ? "sent" : "failed";
  }
  await writeOrkAudit(pool, { channel: "max_out", action: "notify", actorUserId: profile.user_id, details: { status } });
  return { status };
}

/* ---------------------------------------------------------------- comments */

export async function addClaimComment(pool: Pool, claimId: string, userId: string, text: string): Promise<{ eventId: number }> {
  const r = await withTx(pool, async (db) => {
    const claim = await db.query<{ b24_task_id: string }>("SELECT b24_task_id::text FROM ork_claims WHERE id=$1::uuid", [claimId]);
    if (!claim.rows[0]) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    const u = await db.query<{ full_name: string; b24_user_id: string | null }>(
      "SELECT u.full_name, p.b24_user_id::text FROM users u LEFT JOIN ork_profiles p ON p.user_id=u.id WHERE u.id=$1::uuid",
      [userId],
    );
    const ev = await db.query<{ id: string; created_at: Date }>(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label) VALUES ($1::uuid, 'comment', $2, $3::uuid, $4)
       RETURNING id::text, created_at`,
      [claimId, text, userId, u.rows[0]?.full_name ?? ""],
    );
    const eventId = Number(ev.rows[0]!.id);
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("claim", "comment", eventId), "claim.comment", {
      event: "claim.comment",
      claim_b24_task_id: Number(claim.rows[0].b24_task_id),
      text,
      author: { name: u.rows[0]?.full_name ?? "", b24_id: u.rows[0]?.b24_user_id ? Number(u.rows[0].b24_user_id) : null },
      created_at: toMskIso(ev.rows[0]!.created_at),
    });
    return { eventId, outboxId };
  });
  deliverSoon(pool, r.outboxId);
  return { eventId: r.eventId };
}
