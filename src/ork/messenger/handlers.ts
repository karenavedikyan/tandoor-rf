import type { Pool, PoolClient } from "pg";
import { writeOrkAudit } from "../audit";
import { shortPersonName } from "../format";
import { OrkError } from "../errors";
import { recordDecision, type DecisionResult } from "../service";
import type { TanbotMaxMessageApi } from "./tanbot-message-api";
import { ORK_CALLBACK_PAYLOAD } from "./update-parse";
import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";

const COMMENT_TTL_MINUTES = 30;
const MAX_COMMENT_LENGTH = 4000;

export async function firstOrkMessengerDedup(pool: Pool, key: string): Promise<boolean> {
  const r = await pool.query(
    "INSERT INTO ork_approval_messenger_dedup (dedup_key) VALUES ($1) ON CONFLICT DO NOTHING",
    [key.slice(0, 600)],
  );
  return (r.rowCount ?? 0) > 0;
}

function lifecycleInactiveReply(err: unknown): string | null {
  if (err instanceof OrkError) {
    if (err.code === "claim_archived") return "Рекламация в архиве, запрос неактивен.";
    if (err.code === "claim_deleted") return "Рекламация удалена, запрос неактивен.";
  }
  return null;
}

type DecisionOrInactive = DecisionResult | { lifecycleMessage: string };

async function recordDecisionSafe(
  pool: Pool,
  input: Parameters<typeof recordDecision>[1],
): Promise<DecisionOrInactive> {
  try {
    return await recordDecision(pool, input);
  } catch (err) {
    const msg = lifecycleInactiveReply(err);
    if (msg) return { lifecycleMessage: msg };
    throw err;
  }
}

function inactiveOrReply(result: DecisionOrInactive, decision: string): string {
  if ("lifecycleMessage" in result) return result.lifecycleMessage;
  return decisionReply(result, decision);
}

async function approvalInactiveMessengerReply(pool: Pool, approvalId: string): Promise<string | null> {
  const r = await pool.query<{ archived_at: Date | null; deleted_at: Date | null }>(
    `SELECT c.archived_at, c.deleted_at FROM ork_approvals a
       JOIN ork_claims c ON c.id = a.claim_id WHERE a.id = $1`,
    [approvalId],
  );
  const row = r.rows[0];
  if (!row) return "Запрос не найден.";
  if (row.deleted_at) return "Рекламация удалена, запрос неактивен.";
  if (row.archived_at) return "Рекламация в архиве, запрос неактивен.";
  return null;
}

function messengerTextForResolveError(error: unknown): string | null {
  if (!(error instanceof OrkError)) return null;
  if (error.code === "ALREADY_DECIDED") return "Решение по этому запросу уже принято.";
  if (error.code === "REASSIGNED") return "Запрос переназначен другому согласующему.";
  return null;
}

function decisionReply(result: DecisionResult, decision: string): string {
  if (result.kind === "final") {
    return decision === "ok" ? "Решение сохранено: согласовано." : decision === "no" ? "Решение сохранено: отказ." : "Правка отправлена агенту.";
  }
  if (result.kind === "partial") return "Ваше «Ок» сохранено. Ждём второго согласующего.";
  if (result.kind === "already_decided" || result.kind === "closed") return "Решение по этому запросу уже принято.";
  if (result.kind === "not_approver") return "Этот запрос адресован другому согласующему.";
  if (result.kind === "reassigned") return "Запрос переназначен другому согласующему.";
  return "Запрос не найден.";
}

async function resolveActorForApproval(
  client: Pool | PoolClient,
  approvalId: string,
  lkUserId: string,
): Promise<{ approverUserId: string; actorUserId: string; actorLabel: string } | null> {
  const direct = await client.query(
    "SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND NOT closed_without_decision",
    [approvalId, lkUserId],
  );
  if (direct.rowCount) {
    const name = await client.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [lkUserId]);
    return { approverUserId: lkUserId, actorUserId: lkUserId, actorLabel: name.rows[0]?.full_name ?? "" };
  }
  const deputy = await client.query<{ approver_id: string; principal_name: string; deputy_name: string }>(
    `SELECT aa.user_id::text AS approver_id, u.full_name AS principal_name, d.full_name AS deputy_name
       FROM ork_approval_approvers aa
       JOIN user_work_settings ws ON ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
       JOIN users u ON u.id = aa.user_id
       JOIN users d ON d.id = ws.deputy_user_id
      WHERE aa.approval_id = $1 AND aa.decision IS NULL AND NOT aa.closed_without_decision
      LIMIT 1`,
    [approvalId, lkUserId],
  );
  const row = deputy.rows[0];
  if (!row) {
    const deputyOfClosed = await client.query<{ closed_note: string | null }>(
      `SELECT aa.closed_note FROM ork_approval_approvers aa
       JOIN user_work_settings ws ON ws.user_id = aa.user_id AND ws.absent AND ws.deputy_user_id = $2::uuid
       WHERE aa.approval_id = $1 AND aa.closed_without_decision
       LIMIT 1`,
      [approvalId, lkUserId],
    );
    if (deputyOfClosed.rowCount) {
      const note = deputyOfClosed.rows[0]?.closed_note ?? "";
      if (note.startsWith("Ответил")) {
        throw new OrkError(409, "ALREADY_DECIDED", "Решение по этому запросу уже принято.");
      }
      throw new OrkError(409, "REASSIGNED", "Запрос переназначен другому согласующему.");
    }
    const removed = await client.query<{ closed_note: string | null }>(
      "SELECT closed_note FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid AND closed_without_decision",
      [approvalId, lkUserId],
    );
    if (removed.rowCount) {
      const note = removed.rows[0]?.closed_note ?? "";
      if (note.startsWith("Ответил")) {
        throw new OrkError(409, "ALREADY_DECIDED", "Решение по этому запросу уже принято.");
      }
      throw new OrkError(409, "REASSIGNED", "Запрос переназначен другому согласующему.");
    }
    return null;
  }
  return {
    approverUserId: row.approver_id,
    actorUserId: lkUserId,
    actorLabel: `${row.deputy_name} за ${shortPersonName(row.principal_name)}`,
  };
}

export async function handleOrkMaxCallback(
  pool: Pool,
  api: TanbotMaxMessageApi,
  input: { maxUserId: bigint; callbackId: string; payload: string; lkUserId: string },
): Promise<void> {
  const m = ORK_CALLBACK_PAYLOAD.exec(input.payload);
  if (!m) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "Кнопка устарела." });
    return;
  }
  const approvalId = m[1]!;
  const action = m[2] as "ok" | "no" | "edit" | "skip";
  let actor: Awaited<ReturnType<typeof resolveActorForApproval>>;
  try {
    actor = await resolveActorForApproval(pool, approvalId, input.lkUserId);
  } catch (error) {
    const text = messengerTextForResolveError(error);
    if (text) {
      await api.answerCallback({ callbackId: input.callbackId, notification: text });
      return;
    }
    throw error;
  }
  if (!actor) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "Этот запрос адресован другому согласующему." });
    return;
  }
  const channel = "max" as const;
  if (action === "ok") {
    const result = await recordDecisionSafe(pool, {
      approvalId,
      userId: actor.approverUserId,
      decision: "ok",
      comment: "",
      editedDraftText: null,
      channel,
      actingUserId: actor.actorUserId,
      actorLabel: actor.actorLabel,
    });
    await api.answerCallback({ callbackId: input.callbackId, notification: inactiveOrReply(result, "ok") });
    return;
  }
  if (action === "skip") {
    const pending = await pool.query(
      `DELETE FROM ork_approval_pending_replies WHERE channel='max' AND messenger_user_id=$1 AND approval_id=$2 AND decision='no' AND expires_at > NOW() RETURNING 1`,
      [input.maxUserId.toString(), approvalId],
    );
    if (!pending.rowCount) {
      await api.answerCallback({ callbackId: input.callbackId, notification: "Нажмите «Нет» ещё раз." });
      return;
    }
    const result = await recordDecisionSafe(pool, {
      approvalId,
      userId: actor.approverUserId,
      decision: "no",
      comment: "",
      editedDraftText: null,
      channel,
      actingUserId: actor.actorUserId,
      actorLabel: actor.actorLabel,
    });
    await api.answerCallback({ callbackId: input.callbackId, notification: inactiveOrReply(result, "no") });
    return;
  }
  const state = await pool.query<{ status: string; decision: string | null; options: string[] }>(
    `SELECT a.status, aa.decision, a.options FROM ork_approvals a
       JOIN ork_approval_approvers aa ON aa.approval_id=a.id AND aa.user_id=$2::uuid WHERE a.id=$1`,
    [approvalId, actor.approverUserId],
  );
  const s = state.rows[0];
  if (!s || s.status !== "pending" || s.decision || !s.options.includes(action)) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "Решение по этому запросу уже принято." });
    return;
  }
  const inactiveMsg = await approvalInactiveMessengerReply(pool, approvalId);
  if (inactiveMsg) {
    await api.answerCallback({ callbackId: input.callbackId, notification: inactiveMsg });
    return;
  }
  await pool.query(
    `INSERT INTO ork_approval_pending_replies (channel, messenger_user_id, approval_id, lk_user_id, approver_user_id, decision, expires_at)
     VALUES ('max', $1, $2, $3::uuid, $4::uuid, $5, NOW() + make_interval(mins => $6::int))
     ON CONFLICT (channel, messenger_user_id) DO UPDATE SET approval_id=EXCLUDED.approval_id, lk_user_id=EXCLUDED.lk_user_id,
       approver_user_id=EXCLUDED.approver_user_id, decision=EXCLUDED.decision, expires_at=EXCLUDED.expires_at, created_at=NOW()`,
    [input.maxUserId.toString(), approvalId, input.lkUserId, actor.approverUserId, action, COMMENT_TTL_MINUTES],
  );
  const prompt = action === "edit" ? "Напишите правку одним сообщением." : "Напишите причину отказа одним сообщением или нажмите «Без комментария».";
  await api.answerCallback({ callbackId: input.callbackId, notification: action === "edit" ? "Напишите правку" : "Напишите причину" });
  const buttons: MaxInlineButton[][] | undefined =
    action === "no" ? [[{ type: "callback", text: "Без комментария", payload: `ork:${approvalId}:skip` }]] : undefined;
  await api.sendMessage({ userId: input.maxUserId, text: prompt, buttons });
}

export async function handleOrkMaxPendingText(
  pool: Pool,
  api: TanbotMaxMessageApi,
  input: { maxUserId: bigint; text: string; lkUserId: string },
): Promise<boolean> {
  const pending = await pool.query<{ approval_id: string; decision: "no" | "edit"; approver_user_id: string }>(
    `DELETE FROM ork_approval_pending_replies WHERE channel='max' AND messenger_user_id=$1 AND lk_user_id=$2::uuid AND expires_at > NOW()
     RETURNING approval_id, decision, approver_user_id`,
    [input.maxUserId.toString(), input.lkUserId],
  );
  const p = pending.rows[0];
  if (!p) return false;
  const text = input.text.trim().slice(0, MAX_COMMENT_LENGTH);
  if (!text) {
    await api.sendMessage({ userId: input.maxUserId, text: "Текст не может быть пустым." });
    return true;
  }
  const inactiveMsg = await approvalInactiveMessengerReply(pool, p.approval_id);
  if (inactiveMsg) {
    await api.sendMessage({ userId: input.maxUserId, text: inactiveMsg });
    return true;
  }
  let actor: Awaited<ReturnType<typeof resolveActorForApproval>>;
  try {
    actor = await resolveActorForApproval(pool, p.approval_id, input.lkUserId);
  } catch (error) {
    const msg = messengerTextForResolveError(error);
    if (msg) {
      await api.sendMessage({ userId: input.maxUserId, text: msg });
      return true;
    }
    throw error;
  }
  const result = await recordDecisionSafe(pool, {
    approvalId: p.approval_id,
    userId: p.approver_user_id,
    decision: p.decision,
    comment: text,
    editedDraftText: null,
    channel: "max",
    actingUserId: actor?.actorUserId ?? input.lkUserId,
    actorLabel: actor?.actorLabel,
  });
  await api.sendMessage({ userId: input.maxUserId, text: inactiveOrReply(result, p.decision) });
  return true;
}

export async function handleOrkTelegramCallback(
  pool: Pool,
  input: { telegramUserId: string; payload: string; lkUserId: string },
): Promise<{ text: string; replyMarkup?: { inline_keyboard: { text: string; callback_data: string }[][] } } | null> {
  const m = ORK_CALLBACK_PAYLOAD.exec(input.payload);
  if (!m) return null;
  const approvalId = m[1]!;
  const action = m[2] as "ok" | "no" | "edit" | "skip";
  let actor: Awaited<ReturnType<typeof resolveActorForApproval>>;
  try {
    actor = await resolveActorForApproval(pool, approvalId, input.lkUserId);
  } catch (error) {
    const text = messengerTextForResolveError(error);
    if (text) return { text };
    throw error;
  }
  if (!actor) return { text: "Этот запрос адресован другому согласующему." };
  if (action === "ok") {
    const result = await recordDecisionSafe(pool, {
      approvalId,
      userId: actor.approverUserId,
      decision: "ok",
      comment: "",
      editedDraftText: null,
      channel: "telegram",
      actingUserId: actor.actorUserId,
      actorLabel: actor.actorLabel,
    });
    return { text: inactiveOrReply(result, "ok") };
  }
  if (action === "skip") {
    await pool.query(
      `DELETE FROM ork_approval_pending_replies WHERE channel='telegram' AND messenger_user_id=$1 AND approval_id=$2 AND decision='no'`,
      [input.telegramUserId, approvalId],
    );
    const result = await recordDecisionSafe(pool, {
      approvalId,
      userId: actor.approverUserId,
      decision: "no",
      comment: "",
      editedDraftText: null,
      channel: "telegram",
      actingUserId: actor.actorUserId,
      actorLabel: actor.actorLabel,
    });
    return { text: inactiveOrReply(result, "no") };
  }
  const inactiveMsg = await approvalInactiveMessengerReply(pool, approvalId);
  if (inactiveMsg) return { text: inactiveMsg };
  await pool.query(
    `INSERT INTO ork_approval_pending_replies (channel, messenger_user_id, approval_id, lk_user_id, approver_user_id, decision, expires_at)
     VALUES ('telegram', $1, $2, $3::uuid, $4::uuid, $5, NOW() + make_interval(mins => $6::int))
     ON CONFLICT (channel, messenger_user_id) DO UPDATE SET approval_id=EXCLUDED.approval_id, lk_user_id=EXCLUDED.lk_user_id,
       approver_user_id=EXCLUDED.approver_user_id, decision=EXCLUDED.decision, expires_at=EXCLUDED.expires_at, created_at=NOW()`,
    [input.telegramUserId, approvalId, input.lkUserId, actor.approverUserId, action, COMMENT_TTL_MINUTES],
  );
  const prompt = action === "edit" ? "Напишите правку одним сообщением." : "Напишите причину отказа одним сообщением.";
  if (action === "no") {
    return {
      text: prompt,
      replyMarkup: { inline_keyboard: [[{ text: "Без комментария", callback_data: `ork:${approvalId}:skip` }]] },
    };
  }
  return { text: prompt };
}

export async function handleOrkTelegramPendingText(
  pool: Pool,
  input: { telegramUserId: string; text: string; lkUserId: string },
): Promise<string | null> {
  const pending = await pool.query<{ approval_id: string; decision: "no" | "edit"; approver_user_id: string }>(
    `DELETE FROM ork_approval_pending_replies WHERE channel='telegram' AND messenger_user_id=$1 AND lk_user_id=$2::uuid AND expires_at > NOW()
     RETURNING approval_id, decision, approver_user_id`,
    [input.telegramUserId, input.lkUserId],
  );
  const p = pending.rows[0];
  if (!p) return null;
  const text = input.text.trim().slice(0, MAX_COMMENT_LENGTH);
  if (!text) return "Текст не может быть пустым.";
  const inactiveMsg = await approvalInactiveMessengerReply(pool, p.approval_id);
  if (inactiveMsg) return inactiveMsg;
  let actor: Awaited<ReturnType<typeof resolveActorForApproval>>;
  try {
    actor = await resolveActorForApproval(pool, p.approval_id, input.lkUserId);
  } catch (error) {
    return messengerTextForResolveError(error) ?? null;
  }
  const result = await recordDecisionSafe(pool, {
    approvalId: p.approval_id,
    userId: p.approver_user_id,
    decision: p.decision,
    comment: text,
    editedDraftText: null,
    channel: "telegram",
    actingUserId: actor?.actorUserId ?? input.lkUserId,
    actorLabel: actor?.actorLabel,
  });
  if (!("lifecycleMessage" in result)) {
    await writeOrkAudit(pool, { channel: "telegram_in", action: "approval.text_reply", actorUserId: input.lkUserId, target: p.approval_id });
  }
  return inactiveOrReply(result, p.decision);
}