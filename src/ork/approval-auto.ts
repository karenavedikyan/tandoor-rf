import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { enqueueAgentEvent, buildDeliveryId } from "./agent-webhook";
import { toMskIso } from "./format";
import { orkStageTitle } from "./stage-catalog";
import {
  evaluateStoredRuleBroken,
  resolveApprovers,
  resolvePrimaryRule,
  type ApproverRuleLayer,
} from "./approval-resolve";
import type { ApprovalInput } from "./validate";

function newApprovalId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(20);
  let out = "apr_";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

type Db = Pool | PoolClient;

export type AutoApprovalMeta = {
  layer: Exclude<ApproverRuleLayer, "general">;
  category: string | null;
};

export async function detectAutoApprovalNone(
  db: Db,
  input: {
    claimId: string;
    category: string | null;
    actionCode: string;
    stage: string;
    clientGuid: string | null;
    amount: number | null;
    thresholdRub: number;
    clientIsTop: boolean;
    clientIsKey: boolean;
    repeatReasons: string[];
  },
): Promise<AutoApprovalMeta | null> {
  const resolved = await resolveApprovers(db, {
    claimId: input.claimId,
    category: input.category,
    actionCode: input.actionCode,
    stage: input.stage,
    clientGuid: input.clientGuid,
    amount: input.amount,
    thresholdRub: input.thresholdRub,
    clientIsTop: input.clientIsTop,
    clientIsKey: input.clientIsKey,
    repeatReasons: input.repeatReasons,
  });
  if (resolved.length > 0) return null;

  const primary = await resolvePrimaryRule(db, {
    claimId: input.claimId,
    category: input.category,
    actionCode: input.actionCode,
    stage: input.stage,
    clientGuid: input.clientGuid,
  });
  if (!primary) return null;
  if (primary.spec.approver_kind === "none" && primary.layer === "general") return null;
  if (primary.spec.approver_kind !== "none") {
    const broken = await evaluateStoredRuleBroken(db, primary.spec, input.clientGuid);
    if (broken) return null;
    return null;
  }
  if (primary.layer === "claim" || primary.layer === "category") {
    return { layer: primary.layer, category: input.category };
  }
  return null;
}

function autoEventText(meta: AutoApprovalMeta): string {
  if (meta.layer === "claim") return "Без подтверждения: настройка рекламации";
  const labels: Record<string, string> = { VH: "ВХ", MK: "МК", NP: "НП", HW: "Фурнитура", SRV: "Доставка и установка" };
  const cat = meta.category ? labels[meta.category] ?? meta.category : "направление";
  return `Без подтверждения: правило направления ${cat}`;
}

export type HumanAutoContext = {
  actorUserId: string;
  actorName: string;
  question: string;
};

/** Создаёт согласование и сразу закрывает его как «ок», без уведомлений людям. */
export async function insertAutoDecidedApproval(
  db: Db,
  input: ApprovalInput & { claimId: string; claimNo: string; actionCode: string; testMode: boolean },
  meta: AutoApprovalMeta,
  human?: HumanAutoContext,
): Promise<{ approvalId: string }> {
  const approvalId = newApprovalId();
  const now = new Date();
  await db.query(
    `INSERT INTO ork_approvals (id, claim_id, stage, agent_code, question, options, amount, draft_kind, draft_text, due_at, priority,
        requested_roles, rules_applied, test_mode, section, object_type, action_code, awaiting_second, status, decision, decided_at)
     VALUES ($1,$2::uuid,$3,$4,$5,$6::text[],$7,$8,$9,$10,$11,$12::text[],$13::text[],$14,$15,$16,$17,FALSE,'decided','ok',$18)`,
    [
      approvalId,
      input.claimId,
      input.stage,
      input.agentCode,
      input.question,
      input.options,
      input.amount ?? null,
      input.draftKind ?? null,
      input.draftText ?? null,
      input.dueAt ?? null,
      input.priority,
      [],
      [],
      input.testMode,
      input.section,
      input.objectType,
      input.actionCode,
      now,
    ],
  );
  if (human) {
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'approval_requested_human', $2, $3, $4::uuid, $5, $6::jsonb)`,
      [
        input.claimId,
        human.question,
        approvalId,
        human.actorUserId,
        human.actorName,
        JSON.stringify({ stage: input.stage, requested_by_human: true, auto: true }),
      ],
    );
  } else {
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_label, payload)
       VALUES ($1::uuid, 'approval_created', $2, $3, 'ИИ-агент ОРК', $4::jsonb)`,
      [input.claimId, input.question, approvalId, JSON.stringify({ auto: true, ...meta })],
    );
  }
  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, approval_id, actor_label, payload)
     VALUES ($1::uuid, 'approval_decision', $2, $3, 'Система', $4::jsonb)`,
    [input.claimId, autoEventText(meta), approvalId, JSON.stringify({ decision: "ok", auto: true, final: true })],
  );
  await enqueueAgentEvent(db, buildDeliveryId(approvalId, "auto_ok"), "approval.decided", {
    event: "approval.decided",
    approval_id: approvalId,
    claim_b24_task_id: input.claimB24TaskId,
    claim_no: input.claimNo,
    test_mode: input.testMode,
    stage: input.stage,
    stage_title: orkStageTitle(input.stage),
    decision: "ok",
    comment: "",
    edited_draft_text: null,
    decided_by: { name: "Система", b24_id: null, role: "system" },
    decided_at: toMskIso(now),
    channel: human ? "lk" : "agent",
    auto_approval: true,
    question: input.question,
    approvals: [],
  });
  return { approvalId };
}